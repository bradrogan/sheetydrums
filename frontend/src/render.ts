// VexFlow's `GhostNote` is an invisible tickable that occupies time without
// drawing anything — we use it to hold silent rest time. (Note: this is NOT a
// drum "ghost note", which is a soft snare hit; that's a separate v2 feature.)
// Aliased to `InvisibleRest` so our code never conflates the two.
import {
  Renderer, Stave, StaveNote, Voice, Formatter, Stem, Beam, Tuplet, Dot,
  GraceNote, GraceNoteGroup, Parenthesis, Modifier,
  GhostNote as InvisibleRest,
} from 'vexflow';
import type { DrumTranscriptionEventsV1Draft, Note } from './generated/events';

type SchemaDrumClass = Note['instrument'];

/**
 * Notehead glyph style per drum class:
 *   'normal'   — filled oval (kick, snare, toms)
 *   'x'        — cross / X (closed hi-hat, ride, crash, chick)
 *   'circle-x' — X inside a circle (open hi-hat) — the standard way to
 *                distinguish an open hi-hat from a closed one at the notehead.
 */
type NoteheadStyle = 'normal' | 'x' | 'circle-x';

/** Notehead style → VexFlow key suffix (empty = default filled notehead). */
const NOTEHEAD_SUFFIX: Record<NoteheadStyle, string> = {
  normal: '',
  x: '/x2', // noteheadXBlack
  'circle-x': '/x3', // noteheadCircleX
};

/**
 * Mapping from each schema drum class to its position on the 5-line percussion
 * staff, and which notehead glyph it draws.
 *
 * Position uses VexFlow's pitch-coordinate convention even though we render
 * with the percussion clef. Treble-clef mnemonic for the staff lines (bottom
 * to top): E G B D F (E/4, G/4, B/4, D/5, F/5). Spaces: F A C E.
 *
 *   - Above top line: G/5 (hi-hat / closed=X, open=circled-X)
 *   - Above staff:    A/5 (crash)
 *   - Top line F/5:   ride
 *   - 4th space E/5:  high tom
 *   - 4th line D/5:   mid tom
 *   - 3rd space C/5:  snare
 *   - 2nd space A/4:  low (floor) tom
 *   - 1st space F/4:  kick
 *   - Below staff D/4: hi-hat chick (pedal)
 */
const DRUM_POSITION: Record<SchemaDrumClass, { key: string; notehead: NoteheadStyle }> = {
  kick:         { key: 'f/4', notehead: 'normal' },
  snare:        { key: 'c/5', notehead: 'normal' },
  hihat_closed: { key: 'g/5', notehead: 'x' },
  hihat_open:   { key: 'g/5', notehead: 'circle-x' },
  hihat_chick:  { key: 'd/4', notehead: 'x' },
  ride:         { key: 'f/5', notehead: 'x' },
  crash:        { key: 'a/5', notehead: 'x' },
  tom_high:     { key: 'e/5', notehead: 'normal' },
  tom_mid:      { key: 'd/5', notehead: 'normal' },
  tom_low:      { key: 'a/4', notehead: 'normal' },
};

/**
 * Schema `duration` strings (`"1"`, `"1/4"`, ...) → VexFlow duration codes.
 * Used only for *tuplet* notes — for them the schema's duration is the
 * *written* note value (e.g. "1/8" for an 8th-note triplet member), with the
 * actual played duration scaled by normal/actual inside the Tuplet wrapper.
 * Non-tuplet notes use gap-based duration instead.
 */
const VF_DURATION: Record<Note['duration'], string> = {
  '1':    'w',
  '1/2':  'h',
  '1/4':  'q',
  '1/8':  '8',
  '1/16': '16',
  '1/32': '32',
};

/**
 * Map gap-to-next-hit (in 1/16ths of a whole note) → VexFlow duration code.
 * Drum notation convention: the *written* duration of a non-tuplet hit is
 * determined by when the NEXT hit anywhere on the kit lands, not by the
 * schema's per-note duration field. So we recompute from position gaps for
 * non-tuplet notes.
 */
function gapToDuration(gapInSixteenths: number): string {
  // Clean lookups first (exact 16ths).
  switch (gapInSixteenths) {
    case 16: return 'w';   // whole
    case 12: return 'hd';  // dotted half
    case 8:  return 'h';   // half
    case 6:  return 'qd';  // dotted quarter
    case 4:  return 'q';   // quarter
    case 3:  return '8d';  // dotted eighth
    case 2:  return '8';   // eighth
    case 1:  return '16';  // sixteenth
  }
  // Irregular gap (e.g. 5, 7, 9, ...): round down to nearest representable
  // duration. The result loses 1-3 sixteenths of accuracy at most; a proper
  // fix is tied-note rendering, which is v2 work.
  if (gapInSixteenths >= 12) return 'hd';
  if (gapInSixteenths >= 8)  return 'h';
  if (gapInSixteenths >= 6)  return 'qd';
  if (gapInSixteenths >= 4)  return 'q';
  if (gapInSixteenths >= 3)  return '8d';
  if (gapInSixteenths >= 2)  return '8';
  return '16';
}

export const BAR_SVG_WIDTH = 800;
export const BAR_SVG_HEIGHT = 140;
// Stave spans the full viewBox width so adjacent bars (2-per-line, no CSS gap)
// touch — the staff lines and barlines join like real measures.
const STAVE_X = 0;
const STAVE_Y = 30;
const STAVE_WIDTH = 800;
// Room to tuck a leading note's left-side ornament inside the bar (grace notes
// and left parentheses draw to the LEFT of the principal; at the bar's left edge
// they'd otherwise spill past the barline into the previous bar). A flam's grace
// note is wider than a parenthesis.
const GRACE_INSET_PX = 13;
const PAREN_INSET_PX = 8;

/**
 * Width handed to VexFlow's Formatter. The 800-wide screen bar keeps its
 * historical STAVE_WIDTH - 80. Narrow (print) bars justify into the stave's
 * actual note region, so a clef at the line start doesn't push notes past the
 * barline.
 */
function formatWidth(bv: BarView): number {
  if (bv.width === STAVE_WIDTH) return STAVE_WIDTH - 80;
  return Math.max(40, bv.contentX1 - bv.contentX0 - 16);
}

/** One rendered note's geometry, keyed to its position in the bar. */
export interface NoteView {
  /** Position within the bar as a whole-note fraction (0 = downbeat). */
  position: number;
  /** x of the note column in the 800-coordinate SVG space (== on-screen px). */
  xPx: number;
  instrument: SchemaDrumClass;
}

/** Everything the sync + edit layers need about one rendered bar. */
export interface BarView {
  index: number;
  startSeconds: number;
  endSeconds: number;
  /** The `.bar-row` element (label + svg host). Stable across redraws. */
  row: HTMLElement;
  /** The `.bar-svg` host — positioning context for overlays; stable across redraws. */
  svgHost: HTMLDivElement;
  playhead: HTMLElement;
  highlight: HTMLElement;
  /** Left/right x of the note-laying region (getNoteStartX/getNoteEndX). */
  contentX0: number;
  contentX1: number;
  svgHeight: number;
  notes: NoteView[];
  /** Bar length in whole notes (num/den) — normalizes note positions to 0..1. */
  barWholeNotes: number;
  /** In grid (edit) mode: x of every 16th slot 0..maxSixteenth, for snapping. */
  gridXs?: number[];
  /** Whether this bar drew the clef + time signature (the first bar). */
  showClef: boolean;
  /** Draw the time signature after the clef. Defaults to showClef; the print
   *  layout repeats the clef at every line start but the meter only once. */
  showTimeSig: boolean;
  timeSig: string;
  /** viewBox width of this bar's SVG. 800 on screen; narrower for print. */
  width: number;
}

export interface RenderModel {
  bars: BarView[];
  /** y-pixel (800-coord space) of each instrument's staff line — for hit-testing. */
  instrumentYs: Record<SchemaDrumClass, number>;
}

/** The 10 schema classes, in top-to-bottom staff order (for edit dropdowns). */
export const SCHEMA_CLASSES: SchemaDrumClass[] = [
  'crash', 'hihat_open', 'hihat_closed', 'ride', 'tom_high',
  'tom_mid', 'snare', 'tom_low', 'kick', 'hihat_chick',
];

export type { SchemaDrumClass };

/**
 * Staff-line number for each instrument (VexFlow convention: line 0 = top line
 * F/5, increasing downward, half-steps for spaces). Derived from DRUM_POSITION;
 * used to place added notes at the clicked pitch.
 */
const INSTRUMENT_LINE: Record<SchemaDrumClass, number> = {
  crash: -1, hihat_open: -0.5, hihat_closed: -0.5, ride: 0, tom_high: 0.5,
  tom_mid: 1, snare: 1.5, tom_low: 2.5, kick: 3.5, hihat_chick: 4.5,
};

function computeInstrumentYs(): Record<SchemaDrumClass, number> {
  const probe = new Stave(STAVE_X, STAVE_Y, STAVE_WIDTH);
  const ys = {} as Record<SchemaDrumClass, number>;
  for (const cls of SCHEMA_CLASSES) {
    ys[cls] = probe.getYForLine(INSTRUMENT_LINE[cls]);
  }
  return ys;
}

export function renderScore(
  container: HTMLElement,
  events: DrumTranscriptionEventsV1Draft,
  // Render in the fixed 16th grid (edit layout) rather than the proportional
  // view — used for the tuning preview so classification changes are legible.
  opts?: { grid?: boolean },
): RenderModel {
  container.innerHTML = '';

  const tsLabel = `${events.time_signature.numerator}/${events.time_signature.denominator}`;
  const bars = events.bars;

  // Bar length in seconds from tempo × time signature — used to give the last
  // bar an end time (all earlier bars end at the next bar's start).
  const [num, den] = tsLabel.split('/').map(Number);
  const beatsPerBar = num ?? 4;
  const secPerBeat = 60 / events.tempo_bpm;
  // A "beat" in start_seconds terms is a quarter note; scale by 4/den for the
  // meter's beat unit.
  const barSeconds = secPerBeat * beatsPerBar * (4 / (den ?? 4));

  const barViews: BarView[] = [];
  for (const [i, bar] of bars.entries()) {
    const startSeconds = bar.start_seconds;
    const endSeconds =
      i + 1 < bars.length ? bars[i + 1]!.start_seconds : startSeconds + barSeconds;
    const bv = makeBarView(bar.index, startSeconds, endSeconds, i === 0, tsLabel);
    container.appendChild(bv.row);
    drawBar(bv, bar, opts?.grid ?? false);
    barViews.push(bv);
  }
  return { bars: barViews, instrumentYs: computeInstrumentYs() };
}

/** Bars per system (line) in the printed PDF. */
export const PRINT_BARS_PER_LINE = 4;
/**
 * viewBox width of one printed bar. Narrower than the 800-wide screen bar, so
 * at PRINT_BARS_PER_LINE across a letter page the staff stays a readable size
 * (≈0.25in tall) while a bar of straight 16ths still has room.
 */
const PRINT_BAR_WIDTH = 320;

/**
 * Render a static, print-only copy of the score: PRINT_BARS_PER_LINE bars per
 * line, each line starting with a percussion clef (time signature on the first
 * line only) and a bar number. Separate from the interactive score so screen
 * layout, playback and edit overlays are untouched. Always the readable (non-
 * grid) engraving.
 */
export function renderPrintScore(
  container: HTMLElement,
  events: DrumTranscriptionEventsV1Draft,
  sourceTitle?: string,
): void {
  container.innerHTML = '';
  const tsLabel = `${events.time_signature.numerator}/${events.time_signature.denominator}`;
  container.appendChild(buildPrintHeader(events, tsLabel, sourceTitle));
  for (const [i, bar] of events.bars.entries()) {
    const lineStart = i % PRINT_BARS_PER_LINE === 0;
    const bv = makeBarView(bar.index, 0, 0, lineStart, tsLabel, PRINT_BAR_WIDTH, i === 0);
    bv.row.className = 'print-bar';
    // Bar number only at each line start, like a printed chart.
    const label = bv.row.querySelector('.bar-label');
    if (label) label.textContent = lineStart ? String(bar.index) : '\u00a0';
    container.appendChild(bv.row);
    drawBar(bv, bar, false);
    // Static copy: no playhead / highlight overlays.
    bv.playhead.remove();
    bv.highlight.remove();
  }
}

/**
 * Strip upload boilerplate from a YouTube-style title: trailing "(Official
 * Video)", "[HQ]", "Lyrics" etc. Leaves real parentheticals ("(Live)") alone.
 */
export function cleanSongTitle(raw: string): string {
  const junk = /official|video|audio|lyric|visuali[sz]er|\bhq\b|\bhd\b|\b4k\b|remaster/i;
  let t = raw.trim();
  for (;;) {
    const m = t.match(/\s*[([]([^()[\]]*)[)\]]\s*$/);
    if (m && junk.test(m[1]!)) { t = t.slice(0, m.index).trim(); continue; }
    const tail = t.match(/\s+(lyrics?|official (music )?video)\s*$/i);
    if (tail) { t = t.slice(0, tail.index).trim(); continue; }
    break;
  }
  return t || raw.trim();
}

/** "Artist - Song" → { artist, song }; otherwise the whole thing is the song. */
export function splitArtist(title: string): { artist?: string; song: string } {
  const m = title.match(/^(.+?)\s+[-–—~]\s+(.+)$/);
  return m ? { artist: m[1]!.trim(), song: m[2]!.trim() } : { song: title };
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Title block for page 1 of the printout: song, artist, tempo, length, meter. */
function buildPrintHeader(
  events: DrumTranscriptionEventsV1Draft,
  tsLabel: string,
  sourceTitle?: string,
): HTMLElement {
  const { artist, song } = splitArtist(cleanSongTitle(sourceTitle || 'Untitled'));
  const header = document.createElement('header');
  header.className = 'print-header';

  const h1 = document.createElement('h1');
  h1.className = 'print-title';
  h1.textContent = song;
  header.appendChild(h1);

  if (artist) {
    const by = document.createElement('div');
    by.className = 'print-artist';
    by.textContent = artist;
    header.appendChild(by);
  }

  const lastBar = events.bars[events.bars.length - 1];
  const duration =
    events.duration_seconds ??
    (lastBar ? lastBar.start_seconds + (60 / events.tempo_bpm) * events.time_signature.numerator : 0);

  const meta = document.createElement('div');
  meta.className = 'print-meta';
  const tempo = document.createElement('span');
  tempo.className = 'print-tempo';
  // ♩ = 136 — the standard metronome mark.
  tempo.innerHTML = `<span class="print-quarter">\u2669</span> = ${Math.round(events.tempo_bpm)}`;
  const facts = document.createElement('span');
  facts.className = 'print-facts';
  facts.textContent = [tsLabel, formatDuration(duration), `${events.bars.length} bars`].join('  ·  ');
  meta.append(tempo, facts);
  header.appendChild(meta);
  return header;
}

/** Build the (empty) DOM skeleton for one bar. Drawing happens in drawBar. */
function makeBarView(
  index: number,
  startSeconds: number,
  endSeconds: number,
  showClef: boolean,
  timeSig: string,
  width = BAR_SVG_WIDTH,
  showTimeSig = showClef,
): BarView {
  const row = document.createElement('div');
  row.className = 'bar-row';
  row.dataset.barIndex = String(index);

  const label = document.createElement('div');
  label.className = 'bar-label';
  label.textContent = `Bar ${index}`;
  row.appendChild(label);

  const svgHost = document.createElement('div');
  svgHost.className = 'bar-svg';
  row.appendChild(svgHost);

  const [num, den] = timeSig.split('/').map(Number);

  // Overlays are created once and re-attached on every drawBar (see drawBar) so
  // their .active state + position survive redraws — entering edit mode or
  // editing a single bar no longer wipes the playhead.
  const playhead = document.createElement('div');
  playhead.className = 'playhead';
  const highlight = document.createElement('div');
  highlight.className = 'note-highlight';

  return {
    index,
    startSeconds,
    endSeconds,
    row,
    svgHost,
    playhead,
    highlight,
    contentX0: STAVE_X,
    contentX1: STAVE_X + width,
    svgHeight: BAR_SVG_HEIGHT,
    notes: [],
    barWholeNotes: (num ?? 4) / (den ?? 4),
    showClef,
    showTimeSig,
    timeSig,
    width,
  };
}

/**
 * Draw (or redraw) `bar` into an existing BarView's svgHost. Clears the host
 * first, so it's safe to call repeatedly after edits — the svgHost element
 * itself is preserved so click handlers bound to it survive.
 */
export function drawBar(
  barView: BarView,
  bar: DrumTranscriptionEventsV1Draft['bars'][number],
  gridMode = false,
  // Verified selections for edit-mode delta coloring; only used in grid mode.
  regions?: OriginRegion[],
  // Before/after preview marks (see DeltaMarks); only used in grid mode.
  marks?: DeltaMarks,
): void {
  const { svgHost, timeSig, showClef, showTimeSig, width } = barView;
  svgHost.innerHTML = '';
  barView.notes = [];
  barView.gridXs = undefined;

  // Playhead + highlight overlays live inside `.bar-svg` (position:relative) so
  // they scroll with the 800px-wide SVG content on narrow screens. They're
  // persistent elements (created in makeBarView) — re-attached rather than
  // recreated so their active state + position survive this redraw.
  svgHost.appendChild(barView.highlight);
  svgHost.appendChild(barView.playhead);

  const renderer = new Renderer(svgHost, Renderer.Backends.SVG);
  renderer.resize(width, BAR_SVG_HEIGHT);
  const ctx = renderer.getContext();
  // VexFlow writes width/height attributes on its SVG but no viewBox.
  // Add one so print CSS can scale the SVG to the page width.
  const svgEl = svgHost.querySelector('svg');
  if (svgEl) {
    svgEl.setAttribute('viewBox', `0 0 ${width} ${BAR_SVG_HEIGHT}`);
    svgEl.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  }

  const stave = new Stave(STAVE_X, STAVE_Y, width);
  if (showClef) {
    stave.addClef('percussion');
    if (showTimeSig) stave.addTimeSignature(timeSig);
  }
  stave.setContext(ctx).draw();

  // The x-range VexFlow lays notes into — the playhead maps bar-time linearly
  // across this region.
  barView.contentX0 = stave.getNoteStartX();
  barView.contentX1 = stave.getNoteEndX();

  const [num, den] = timeSig.split('/').map(Number);
  // Bar length expressed in 1/16ths of a whole note.
  // (numerator / denominator) gives the bar in whole notes; × 16 gives 16ths.
  const barLengthInSixteenths = Math.round(((num ?? 4) / (den ?? 4)) * 16);
  // One beat = 1/den of a whole note → this many 1/16ths. Beams are grouped by
  // beat, so this drives beam grouping.
  const sixteenthsPerBeat = Math.max(1, Math.round(16 / (den ?? 4)));

  // Grid (edit) mode: fixed 16th-note lattice so notes never shift as you edit.
  if (gridMode) {
    drawGridBar(ctx, stave, barView, bar, num ?? 4, den ?? 4, barLengthInSixteenths, sixteenthsPerBeat, regions, marks);
    return;
  }

  // Readable view rendering: tile the bar with notes + rests. Tuplet bars fall
  // back to the (rest-free) gap-based path below, since tuplets don't fit the
  // straight 16th tiling. (No tuplets appear in v1 output today.)
  if (!bar.notes.some((n) => n.tuplet)) {
    const { tickables, noteColumns, beamGroups } = buildBarVoice(
      bar.notes,
      barLengthInSixteenths,
      sixteenthsPerBeat,
    );
    const voice = new Voice({ numBeats: num ?? 4, beatValue: den ?? 4 });
    voice.setStrict(false);
    voice.addTickables(tickables);
    const beams = beamGroups.map((group) => new Beam(group));
    new Formatter().joinVoices([voice]).format([voice], formatWidth(barView));
    insetLeadingOrnament(noteColumns.map((c) => c.note), barView.contentX0);
    voice.draw(ctx, stave);
    for (const beam of beams) beam.setContext(ctx).draw();
    for (const col of noteColumns) {
      barView.notes.push({
        position: col.position,
        xPx: col.note.getAbsoluteX(),
        instrument: col.instrument,
      });
    }
    return;
  }

  const { staveNotes, tuplets, positions, leadingRests, beamGroups } = buildStaveNotes(
    bar.notes,
    barLengthInSixteenths,
    sixteenthsPerBeat,
  );
  if (staveNotes.length === 0) return;

  // strict=false lets the rendered voice be flexible about exact totals
  // (real transcribed bars rarely sum to a perfect whole-note worth of duration).
  const voice = new Voice({ numBeats: num ?? 4, beatValue: den ?? 4 });
  voice.setStrict(false);
  // The leading rests occupy the silent time before the first hit so the
  // formatter places notes at their true metric position (see buildStaveNotes).
  voice.addTickables([...leadingRests, ...staveNotes]);

  // Beam per beat (see buildStaveNotes). Build the Beams BEFORE drawing the
  // voice: Beam construction marks each note as "in a beam", and StaveNote
  // checks that flag during draw() to skip its own stem-flag. Drawing the voice
  // first would render individual flags with the beam overlaid on top.
  const beams = beamGroups.map((group) => new Beam(group));

  new Formatter().joinVoices([voice]).format([voice], formatWidth(barView));
  insetLeadingOrnament(staveNotes, barView.contentX0);
  voice.draw(ctx, stave);

  for (const beam of beams) {
    beam.setContext(ctx).draw();
  }
  // Tuplet brackets/labels drawn last so they sit above the beams.
  for (const tuplet of tuplets) {
    tuplet.setContext(ctx).draw();
  }

  // Capture each note-column's laid-out x (post-format) for playhead/highlight
  // alignment and Phase-2 hit-testing. One entry per StaveNote (a chord shares
  // a column); instrument is the first hit's, used only for display tinting.
  for (let i = 0; i < staveNotes.length; i++) {
    barView.notes.push({
      position: positions[i]!.value,
      xPx: staveNotes[i]!.getAbsoluteX(),
      instrument: positions[i]!.instrument,
    });
  }
}

/**
 * Grid (edit) rendering. Keeps the *same* note values + beaming as view mode
 * (via buildStaveNotes) but forces each note's x onto a fixed per-16th-slot
 * formula (setXShift after formatting) so positions are deterministic — a note
 * never moves when you add or delete others. Gridlines are drawn behind, one per
 * 16th, with quarter-beats emphasized. Because a slot is exactly 1/16 wide, a
 * note's written value still matches the space it spans (a dotted eighth covers
 * three slots, etc.).
 */
function drawGridBar(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ctx: any,
  stave: Stave,
  barView: BarView,
  bar: DrumTranscriptionEventsV1Draft['bars'][number],
  num: number,
  den: number,
  maxSixteenth: number,
  sixteenthsPerBeat: number,
  regions?: OriginRegion[],
  marks?: DeltaMarks,
): void {
  const span = barView.contentX1 - barView.contentX0;
  const gridX = (slot: number): number => barView.contentX0 + (slot / maxSixteenth) * span;

  // Gridlines first so notes render on top. One line per 16th, plus the closing
  // barline; quarter-beats (every sixteenthsPerBeat) are emphasized.
  const gridXs: number[] = [];
  for (let i = 0; i <= maxSixteenth; i++) gridXs.push(gridX(i));
  drawGridlines(ctx, stave, gridXs, sixteenthsPerBeat);
  barView.gridXs = gridXs;

  const { staveNotes, tuplets, positions, leadingRests, beamGroups } = buildStaveNotes(
    bar.notes,
    maxSixteenth,
    sixteenthsPerBeat,
    bar.index,
    regions,
    marks,
  );
  if (staveNotes.length === 0) return;

  const voice = new Voice({ numBeats: num, beatValue: den });
  voice.setStrict(false);
  voice.addTickables([...leadingRests, ...staveNotes]);
  const beams = beamGroups.map((group) => new Beam(group));
  new Formatter().joinVoices([voice]).format([voice], formatWidth(barView));

  // Override the formatter's proportional x with the fixed grid slot x. Shift
  // the TickContext (not x_shift) so each note's grace/parenthesis modifiers move
  // with it — see shiftNoteX.
  for (let i = 0; i < staveNotes.length; i++) {
    const slot = Math.round(positions[i]!.value * 16);
    shiftNoteX(staveNotes[i]!, gridX(slot) - staveNotes[i]!.getAbsoluteX());
  }
  insetLeadingOrnament(staveNotes, barView.contentX0);

  voice.draw(ctx, stave);
  for (const beam of beams) beam.setContext(ctx).draw();
  for (const tuplet of tuplets) tuplet.setContext(ctx).draw();

  for (let i = 0; i < staveNotes.length; i++) {
    barView.notes.push({
      position: positions[i]!.value,
      xPx: staveNotes[i]!.getNoteHeadBeginX(),
      instrument: positions[i]!.instrument,
    });
  }
}

function drawGridlines(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ctx: any,
  stave: Stave,
  gridXs: number[],
  sixteenthsPerBeat: number,
): void {
  const yTop = stave.getYForLine(-2);
  const yBottom = stave.getYForLine(5.5);
  for (let i = 0; i < gridXs.length; i++) {
    const isBeat = i % sixteenthsPerBeat === 0;
    ctx.save();
    ctx.setStrokeStyle(isBeat ? '#9aa4b2' : '#e2e6ea');
    ctx.setLineWidth(isBeat ? 1.4 : 1);
    ctx.beginPath();
    ctx.moveTo(gridXs[i]!, yTop);
    ctx.lineTo(gridXs[i]!, yBottom);
    ctx.stroke();
    ctx.restore();
  }
}

type PositionInfo = { value: number; instrument: SchemaDrumClass };

type BuildResult = {
  staveNotes: StaveNote[];
  tuplets: Tuplet[];
  /** Parallel to staveNotes: the bar-position + lead instrument of each column. */
  positions: PositionInfo[];
  /** Invisible rests holding the silent lead-in before the first hit (may be empty). */
  leadingRests: InvisibleRest[];
  /** Runs of ≥2 beamable notes that fall within the same beat — one Beam each. */
  beamGroups: StaveNote[][];
};

/** True for durations that get beamed (8th and shorter), including dotted. */
function isBeamable(durationCode: string): boolean {
  const base = durationCode.replace(/d+$/, '');
  return base === '8' || base === '16' || base === '32';
}

type VoiceBuild = {
  /** Notes + rests, in order, tiling the whole bar. */
  tickables: StaveNote[];
  /** The note (non-rest) columns, for x-capture + hit-testing. */
  noteColumns: { note: StaveNote; position: number; instrument: SchemaDrumClass }[];
  beamGroups: StaveNote[][];
};

/** A rest glyph on the middle line. `code` is a VexFlow rest duration ('qr', '8r'…). */
function restNote(code: string): StaveNote {
  return new StaveNote({ keys: ['b/4'], duration: code });
}

/**
 * Build a fully readable bar: walk each beat and emit a note at every hit and a
 * rest for every gap (leading, between hits, trailing), so silence is notated
 * rather than left blank. Rests stay within a beat (beat-capped durations
 * guarantee it) and decompose into standard values. Beams join consecutive
 * notes within a beat, broken by rests. A completely empty bar gets one whole
 * rest. (Non-tuplet bars only — the tuplet path stays on buildStaveNotes.)
 */
function buildBarVoice(
  notes: readonly Note[],
  maxSixteenth: number,
  sixteenthsPerBeat: number,
): VoiceBuild {
  const bySlot = new Map<number, Note[]>();
  for (const note of notes) {
    const slot = Math.round(parsePosition(note.position) * 16);
    if (slot < 0 || slot >= maxSixteenth) continue;
    const list = bySlot.get(slot);
    if (list) list.push(note);
    else bySlot.set(slot, [note]);
  }

  if (bySlot.size === 0) {
    return { tickables: [restNote('wr')], noteColumns: [], beamGroups: [] };
  }

  const tickables: StaveNote[] = [];
  const noteColumns: VoiceBuild['noteColumns'] = [];
  const beamGroups: StaveNote[][] = [];
  let run: StaveNote[] = [];
  const flush = (): void => {
    if (run.length >= 2) beamGroups.push(run);
    run = [];
  };

  // Metric rest decomposition: emit the largest standard rest that fits AND is
  // aligned to its own value from the beat start (a value of size N must begin
  // on a multiple of N). This keeps rests reading correctly — e.g. a silence
  // from the "e" to the next beat renders 16th + 8th, not 8th + 16th.
  const restCode: Record<number, string> = { 16: 'wr', 8: 'hr', 4: 'qr', 2: '8r', 1: '16r' };
  const restSizes: number[] = [];
  for (let s = sixteenthsPerBeat; s >= 1; s = Math.floor(s / 2)) restSizes.push(s);
  const emitRests = (from: number, to: number, beatStart: number): void => {
    flush(); // a rest breaks any running beam
    let pos = from;
    while (pos < to) {
      let size = 1;
      for (const cand of restSizes) {
        if (cand <= to - pos && (pos - beatStart) % cand === 0) {
          size = cand;
          break;
        }
      }
      tickables.push(restNote(restCode[size]!));
      pos += size;
    }
  };

  const numBeats = Math.round(maxSixteenth / sixteenthsPerBeat);
  for (let b = 0; b < numBeats; b++) {
    const beatStart = b * sixteenthsPerBeat;
    const beatEnd = beatStart + sixteenthsPerBeat;
    const slots = [...bySlot.keys()]
      .filter((s) => s >= beatStart && s < beatEnd)
      .sort((a, b) => a - b);
    let cursor = beatStart;
    for (let k = 0; k < slots.length; k++) {
      const s = slots[k]!;
      if (s > cursor) emitRests(cursor, s, beatStart);
      const nextOnset = k + 1 < slots.length ? slots[k + 1]! : beatEnd;
      const dur16 = nextOnset - s;
      const hits = bySlot.get(s)!;
      const code = gapToDuration(dur16);
      const note = new StaveNote({ keys: hits.map(keyForHit), duration: code });
      note.setStemDirection(Stem.UP);
      if (code.includes('d')) Dot.buildAndAttach([note], { all: true });
      attachGrace(note, hits);
      attachGhost(note, hits);
      tickables.push(note);
      noteColumns.push({ note, position: s / 16, instrument: hits[0]!.instrument });
      cursor = s + dur16;
      if (isBeamable(code)) run.push(note);
      else flush();
    }
    if (cursor < beatEnd) emitRests(cursor, beatEnd, beatStart);
    flush(); // beat boundary breaks the beam
  }

  return { tickables, noteColumns, beamGroups };
}

/**
 * Greedily decompose `sixteenths` (1/16ths of a whole note) into invisible
 * rests so the formatter reserves that much horizontal space. Used to push the
 * first hit of a bar to its true position when the bar doesn't start on the
 * downbeat (e.g. the drums entering mid-bar). Uses only undotted values — the
 * rests render nothing, so only the total tick count matters.
 */
function makeLeadingRests(sixteenths: number): InvisibleRest[] {
  const table: [number, string][] = [
    [16, 'w'], [8, 'h'], [4, 'q'], [2, '8'], [1, '16'],
  ];
  const rests: InvisibleRest[] = [];
  let rem = Math.max(0, Math.round(sixteenths));
  for (const [value, code] of table) {
    while (rem >= value) {
      rests.push(new InvisibleRest({ duration: code }));
      rem -= value;
    }
  }
  return rests;
}

function buildStaveNotes(
  notes: readonly Note[],
  barLengthInSixteenths: number,
  sixteenthsPerBeat: number,
  barIndex = 0,
  regions?: OriginRegion[],
  marks?: DeltaMarks,
): BuildResult {
  // Group hits at the same position into one chord (one StaveNote, multi-key).
  const byPosition = new Map<string, Note[]>();
  for (const note of notes) {
    const list = byPosition.get(note.position) ?? [];
    list.push(note);
    byPosition.set(note.position, list);
  }

  const sortedPositions = [...byPosition.keys()].sort(
    (a, b) => parsePosition(a) - parsePosition(b),
  );

  // Silent lead-in: if the first hit isn't on the downbeat, reserve that time
  // with invisible rests so notes land at their true metric x.
  const firstOffset16 =
    sortedPositions.length > 0 ? Math.round(parsePosition(sortedPositions[0]!) * 16) : 0;
  const leadingRests = makeLeadingRests(firstOffset16);

  // Tracking which StaveNotes belong to which tuplet group, with the
  // numNotes/notesOccupied ratio carried per group.
  type Membership = { groupId: string; numNotes: number; notesOccupied: number };
  const memberships: (Membership | null)[] = [];
  const staveNotes: StaveNote[] = [];
  const positions: PositionInfo[] = [];
  const durations: string[] = [];

  for (let i = 0; i < sortedPositions.length; i++) {
    const pos = sortedPositions[i]!;
    const hits = byPosition.get(pos);
    if (!hits || hits.length === 0) continue;

    // Tuplet detection: if any hit at this position carries a `tuplet` field,
    // the position is part of that tuplet group.
    const tupletHit = hits.find((h) => h.tuplet);
    const tupletInfo = tupletHit?.tuplet;

    let duration: string;
    if (tupletInfo && tupletHit) {
      // Tuplet members use the schema's *written* duration; the Tuplet wrapper
      // handles the visual scaling.
      duration = VF_DURATION[tupletHit.duration];
    } else {
      // Non-tuplet: written value = time to the next hit, but capped at this
      // note's beat boundary so a value never spills across a beat line. Without
      // the cap, a lone hit near a beat's end (or the bar's last hit) becomes a
      // half/dotted value that spans beats, which breaks beat-grouped beaming
      // (VexFlow won't beam a beat-crossing note) and misrepresents the rhythm.
      const thisIn16 = Math.round(parsePosition(pos) * 16);
      const nextIn16 = i + 1 < sortedPositions.length
        ? Math.round(parsePosition(sortedPositions[i + 1]!) * 16)
        : barLengthInSixteenths;
      const beatBoundary = (Math.floor(thisIn16 / sixteenthsPerBeat) + 1) * sixteenthsPerBeat;
      const gap = Math.max(1, Math.min(nextIn16, beatBoundary) - thisIn16);
      duration = gapToDuration(gap);
    }

    const keys = hits.map(keyForHit);
    const staveNote = new StaveNote({ keys, duration });
    // setStemDirection AFTER construction — the constructor's stemDirection
    // field is silently ignored due to a snake_case/camelCase mismatch
    // between VexFlow 5's runtime and its TypeScript types.
    staveNote.setStemDirection(Stem.UP);
    // VexFlow counts the dot in the note's ticks but doesn't draw the dot glyph
    // unless a Dot modifier is attached. Attach one per notehead for dotted
    // durations so the augmentation dot renders.
    if (duration.includes('d')) {
      Dot.buildAndAttach([staveNote], { all: true });
    }
    // Edit-mode delta coloring: tint verified (user) noteheads. No-op unless
    // `regions` is passed (i.e. only in the grid/edit render path).
    colorByOrigin(staveNote, hits, barIndex, regions);
    colorByMark(staveNote, hits, marks); // before/after preview: overrides origin tint
    attachGrace(staveNote, hits);
    attachGhost(staveNote, hits);
    staveNotes.push(staveNote);
    positions.push({ value: parsePosition(pos), instrument: hits[0]!.instrument });
    durations.push(duration);

    memberships.push(
      tupletInfo
        ? {
            groupId: tupletInfo.group,
            numNotes: tupletInfo.actual,
            notesOccupied: tupletInfo.normal,
          }
        : null,
    );
  }

  // Group StaveNotes by tuplet.group → one Tuplet bracket per group.
  type GroupAccumulator = { notes: StaveNote[]; numNotes: number; notesOccupied: number };
  const byGroupId = new Map<string, GroupAccumulator>();
  for (let i = 0; i < staveNotes.length; i++) {
    const m = memberships[i];
    if (!m) continue;
    const existing = byGroupId.get(m.groupId);
    if (existing) {
      existing.notes.push(staveNotes[i]!);
    } else {
      byGroupId.set(m.groupId, {
        notes: [staveNotes[i]!],
        numNotes: m.numNotes,
        notesOccupied: m.notesOccupied,
      });
    }
  }

  const tuplets: Tuplet[] = [];
  for (const { notes: tupletNotes, numNotes, notesOccupied } of byGroupId.values()) {
    tuplets.push(
      new Tuplet(tupletNotes, { numNotes, notesOccupied }),
    );
  }

  // Beam grouping: group consecutive beamable columns that share a beat (drum
  // notation beams by beat). A note whose written value spills past its beat's
  // boundary still beams with its beat-mates here — VexFlow's default
  // generateBeams refuses to beam across a beat line, which is exactly why two
  // eighths within a beat wouldn't beam when one carried a boundary-crossing
  // (e.g. dotted) duration.
  const beamGroups: StaveNote[][] = [];
  let run: StaveNote[] = [];
  let runBeat = -1;
  const flushRun = (): void => {
    if (run.length >= 2) beamGroups.push(run);
    run = [];
    runBeat = -1;
  };
  for (let i = 0; i < staveNotes.length; i++) {
    const beat = Math.floor(Math.round(positions[i]!.value * 16) / sixteenthsPerBeat);
    if (isBeamable(durations[i]!) && (run.length === 0 || beat === runBeat)) {
      run.push(staveNotes[i]!);
      runBeat = beat;
    } else {
      flushRun();
      if (isBeamable(durations[i]!)) {
        run.push(staveNotes[i]!);
        runBeat = beat;
      }
    }
  }
  flushRun();

  return { staveNotes, tuplets, positions, leadingRests, beamGroups };
}

function keyForHit(hit: Note): string {
  const mapping = DRUM_POSITION[hit.instrument];
  // The suffix picks a non-default notehead glyph (X for cymbals/closed hats,
  // circled-X for open hats); '' leaves the default filled oval.
  return `${mapping.key}${NOTEHEAD_SUFFIX[mapping.notehead]}`;
}

/**
 * Attach a VexFlow grace-note group to a column's StaveNote for any hits that
 * carry a `grace` (flams and grace notes generally; see
 * docs/design/grace-notes-flams.md). No-op when none do. The grace takes its
 * own instrument's staff line + notehead (usually the same as the primary), is
 * an 8th-value by convention, and draws the flam slash unless `slashed` is
 * explicitly false. Grace notes are modifiers, not tickables, so they don't add
 * a noteColumn — playhead geometry stays keyed on the primary note's position.
 */
function attachGrace(note: StaveNote, hits: readonly Note[]): void {
  const graced = hits.filter((h) => h.grace);
  if (graced.length === 0) return;
  const graceNotes = graced.map((h) => {
    const g = h.grace!;
    return new GraceNote({
      keys: [keyForHit({ ...h, instrument: g.instrument })],
      duration: '8',
      slash: g.slashed !== false, // default (absent) = a flam's slash
    });
  });
  note.addModifier(new GraceNoteGroup(graceNotes, false), 0);
}

/**
 * Wrap the notehead(s) of any ghost hits in parentheses (the soft-hit
 * convention; see docs/design/grace-notes-flams.md). A column's StaveNote can be
 * a chord (one key per hit, in `hits` order), so parenthesize per-notehead at
 * the ghost hit's key index — not the whole note — so a ghost snare sharing a
 * beat with a normal hi-hat doesn't parenthesize the hi-hat too.
 */
function attachGhost(note: StaveNote, hits: readonly Note[]): void {
  hits.forEach((h, i) => {
    if (!h.ghost) return;
    note.addModifier(new Parenthesis(Modifier.Position.LEFT), i);
    note.addModifier(new Parenthesis(Modifier.Position.RIGHT), i);
  });
}

/**
 * Move a note — and its left/right modifiers (grace notes, parentheses) — by
 * `dx` px. Shifts the note's TickContext, NOT its `x_shift`: `getAbsoluteX()`
 * (the notehead) and the modifier anchors (which read the TickContext x directly
 * via `alignSubNotesWithNote` / `getModifierStartXY`) both derive from the
 * TickContext x, so they travel together. `setXShift` moves only the notehead,
 * which strands a flam/parenthesis at the formatter's original x — a beat back
 * in grid mode, where we reposition every note. Each note owns its TickContext
 * (one per tick), so this doesn't disturb the others.
 */
function shiftNoteX(note: StaveNote, dx: number): void {
  const tc = note.getTickContext();
  tc.setXOffset(tc.getXOffset() + dx);
}

/**
 * Keep a bar's leading note's left-side ornament inside the bar. Grace notes and
 * left parentheses draw to the left of their principal, so on the first
 * (leftmost) note they spill past the left barline into the adjacent previous
 * bar. Nudge that note right just enough to clear `contentX0`. No-op when the
 * leading note has no such ornament or already sits far enough in. Call after
 * formatting (and after any grid x positioning), before `voice.draw`. `notes`
 * must be in left-to-right order.
 */
function insetLeadingOrnament(notes: StaveNote[], contentX0: number): void {
  const first = notes[0];
  if (!first) return;
  const mods = first.getModifiers();
  const hasGrace = mods.some((m) => m instanceof GraceNoteGroup);
  const hasParen = mods.some((m) => m instanceof Parenthesis);
  if (!hasGrace && !hasParen) return;
  const need = contentX0 + (hasGrace ? GRACE_INSET_PX : PAREN_INSET_PX) - first.getAbsoluteX();
  if (need > 0) shiftNoteX(first, need);
}

export function parsePosition(p: string): number {
  if (p === '0') return 0;
  const slash = p.indexOf('/');
  if (slash === -1) return Number(p);
  return Number(p.slice(0, slash)) / Number(p.slice(slash + 1));
}

/**
 * Format a whole-note fraction as a schema-valid reduced position string.
 * `sixteenths` is the position expressed in 1/16ths of a whole note (an integer
 * after snapping); e.g. 4 → "1/4", 0 → "0", 16 → "1", 6 → "3/8".
 */
export function formatPosition(sixteenths: number): string {
  const n = Math.max(0, Math.round(sixteenths));
  if (n === 0) return '0';
  const g = gcd(n, 16);
  const num = n / g;
  const den = 16 / g;
  return den === 1 ? String(num) : `${num}/${den}`;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

// === Tuning Phase 2: staff lanes (verified selections) ==================
// A "lane" is a selectable staff row. hihat_closed/hihat_open share the `hihat`
// lane (open/closed is a per-note property); everything else — including
// hihat_chick — is its own lane. Mirrors the backend lane_of and edit.ts.

export type LaneKey =
  | 'kick' | 'snare' | 'hihat' | 'hihat_chick' | 'ride' | 'crash'
  | 'tom_high' | 'tom_mid' | 'tom_low';

export function laneOf(instrument: SchemaDrumClass): LaneKey {
  return instrument === 'hihat_open' || instrument === 'hihat_closed'
    ? 'hihat'
    : (instrument as LaneKey);
}

/** A representative instrument per lane — used to look up the lane's staff y. */
const LANE_REPRESENTATIVE: Record<LaneKey, SchemaDrumClass> = {
  kick: 'kick', snare: 'snare', hihat: 'hihat_closed', hihat_chick: 'hihat_chick',
  ride: 'ride', crash: 'crash', tom_high: 'tom_high', tom_mid: 'tom_mid', tom_low: 'tom_low',
};

export const LANE_KEYS: LaneKey[] = Object.keys(LANE_REPRESENTATIVE) as LaneKey[];

/** The lane whose staff line is nearest `y` (a viewBox y, 0..BAR_SVG_HEIGHT). */
export function laneAtY(model: RenderModel, y: number): LaneKey {
  let best: LaneKey = 'snare';
  let bestDist = Infinity;
  for (const lane of LANE_KEYS) {
    const dist = Math.abs(model.instrumentYs[LANE_REPRESENTATIVE[lane]] - y);
    if (dist < bestDist) {
      best = lane;
      bestDist = dist;
    }
  }
  return best;
}

/** The viewBox y (0..BAR_SVG_HEIGHT) of a lane's staff line. */
export function laneYOf(model: RenderModel, lane: LaneKey): number {
  return model.instrumentYs[LANE_REPRESENTATIVE[lane]];
}

/** Vertical half-height (viewBox units) of a selection band around a lane line. */
const LANE_BAND_HALF_H = 7;

/**
 * Draw a translucent selection band for `lane` spanning the full note region of
 * `bv`, appended to the bar's svgHost. Because drawBar clears the host, the
 * caller must re-apply this after each redraw (as with the column highlight).
 * Returns the element so the caller can track/remove it.
 */
export type NoteOrigin = 'base' | 'user' | 'system';

/** Notehead fill/stroke per non-base origin (base keeps VexFlow's default). */
const ORIGIN_STYLE: Record<'user' | 'system', { fillStyle: string; strokeStyle: string }> = {
  user: { fillStyle: '#128a3a', strokeStyle: '#128a3a' }, // verified green (matches the band)
  system: { fillStyle: '#d9660f', strokeStyle: '#d9660f' }, // reserved for the Phase 3 system pass
};

/** Minimal selection shape needed to attribute a note to the user layer. */
export interface OriginRegion {
  lane: string;
  bar_start: number;
  bar_end: number;
}

/**
 * A note's provenance, for delta coloring in EDIT mode. Phase 2 has no system
 * layer, so this is derived locally from the verified selections: a note is
 * `user` if it sits in a verified lane × bar region, else `base`. When Phase 3
 * adds a system pass, swap this for the backend `origin_map` (which also carries
 * `system` — reserved orange above).
 */
export function noteOrigin(
  barIndex: number,
  instrument: SchemaDrumClass,
  regions: OriginRegion[] | undefined,
): NoteOrigin {
  if (!regions) return 'base';
  const lane = laneOf(instrument);
  for (const r of regions) {
    if (r.lane === lane && r.bar_start <= barIndex && barIndex <= r.bar_end) return 'user';
  }
  return 'base';
}

/** Tint a StaveNote's noteheads by per-key origin (a slot can mix base + user
 * hits — e.g. a base kick and a verified hi-hat — so colour per key). */
function colorByOrigin(
  note: StaveNote,
  hits: readonly Note[],
  barIndex: number,
  regions: OriginRegion[] | undefined,
): void {
  if (!regions) return;
  hits.forEach((hit, k) => {
    const o = noteOrigin(barIndex, hit.instrument, regions);
    if (o !== 'base') note.setKeyStyle(k, ORIGIN_STYLE[o]);
  });
}

/** Before/after preview marks, keyed `${instrument}@${position}` (the same key
 * `diffNotation` uses): `removed` on the before staff, `added` on the after one.
 * A reclassify reads as a removed note above and an added note below. */
export type DeltaMarks = Map<string, 'added' | 'removed'>;

const MARK_STYLE: Record<'added' | 'removed', { fillStyle: string; strokeStyle: string }> = {
  added: ORIGIN_STYLE.system, // the reserved system-pass orange
  removed: { fillStyle: '#c62828', strokeStyle: '#c62828' },
};

function colorByMark(note: StaveNote, hits: readonly Note[], marks: DeltaMarks | undefined): void {
  if (!marks || marks.size === 0) return;
  hits.forEach((hit, k) => {
    const m = marks.get(`${hit.instrument}@${hit.position}`);
    if (m) note.setKeyStyle(k, MARK_STYLE[m]);
  });
}

/**
 * Draw `bar` as a "before" staff in its own host directly above `bv`'s staff,
 * for the stacked before/after preview. Uses a scratch copy of the BarView so
 * the real one's geometry (notes, gridXs, playhead) that sync + editing read is
 * untouched. Returns the host; the caller removes it when the preview ends.
 */
export function drawBeforeStaff(
  bv: BarView,
  bar: DrumTranscriptionEventsV1Draft['bars'][number],
  regions: OriginRegion[] | undefined,
  marks: DeltaMarks,
): HTMLDivElement {
  const host = document.createElement('div');
  host.className = 'bar-svg bar-before';
  host.dataset.tag = 'before';
  const scratch: BarView = {
    ...bv,
    svgHost: host,
    playhead: document.createElement('div'),
    highlight: document.createElement('div'),
    notes: [],
  };
  drawBar(scratch, bar, true, regions, marks);
  bv.row.insertBefore(host, bv.svgHost);
  return host;
}

export function drawSelectionBand(bv: BarView, laneY: number, className: string): HTMLDivElement {
  const band = document.createElement('div');
  band.className = className;
  band.style.left = `${(bv.contentX0 / BAR_SVG_WIDTH) * 100}%`;
  band.style.width = `${((bv.contentX1 - bv.contentX0) / BAR_SVG_WIDTH) * 100}%`;
  band.style.top = `${((laneY - LANE_BAND_HALF_H) / BAR_SVG_HEIGHT) * 100}%`;
  band.style.height = `${((2 * LANE_BAND_HALF_H) / BAR_SVG_HEIGHT) * 100}%`;
  bv.svgHost.appendChild(band);
  return band;
}
