import { renderScore, renderPrintScore, cleanSongTitle } from './render';
import { createYouTubePlayer, type PlayerHandle } from './playback';
import { createAudioPlayer } from './audioPlayer';
import { SyncController } from './sync';
import { setupEditing, editSession, type EditHandle } from './edit';
import { setupFixTheRest } from './fixrest';
import { setupTuning } from './tuning';
import { openSettings } from './settings';
import { injectPoo } from './poo';
import * as api from './api';
import type { Notation, Project, ProjectSummary } from './api';

// === DOM references ===

const listSection = byId('list-section');
const progressSection = byId('progress-section');
const projectSection = byId('project-section');
const progressLog = byId('progress-log');
const progressTitle = byId('progress-title');
const progressSteps = byId('progress-steps');
const progressBarFill = byId('progress-bar-fill');
const progressDetail = byId('progress-detail');
const urlForm = byId('url-form') as HTMLFormElement;
const projectGrid = byId('project-grid');
const emptyProjects = byId('empty-projects');
const cancelBtn = byId('cancel-btn');
const settingsBtn = byId('settings-btn');
const backBtn = byId('back-btn');
const pdfBtn = byId('pdf-btn');

function byId(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el;
}

function showOnly(section: HTMLElement): void {
  for (const s of [listSection, progressSection, projectSection]) {
    s.hidden = s !== section;
  }
}

// === Hash routing ===
// `#/`            → projects list
// `#/p/<videoId>` → project view
// The transcription-progress screen is transient imperative state, not a route.

function parseRoute(): { name: 'list' } | { name: 'project'; id: string } {
  const hash = window.location.hash.replace(/^#/, '');
  const m = /^\/p\/([^/]+)$/.exec(hash);
  if (m) return { name: 'project', id: decodeURIComponent(m[1]!) };
  return { name: 'list' };
}

async function route(): Promise<void> {
  const r = parseRoute();
  if (r.name === 'project') {
    await showProject(r.id);
  } else {
    await showList();
  }
}

// The hash we're currently showing. `reverting` guards the programmatic hash
// reset we do when the user cancels leaving an edited project.
let currentHash = window.location.hash || '#/';
let reverting = false;

// Single guard point for ALL hash navigation — in-app buttons, the sheetydrums
// home link, and the browser Back/Forward buttons all funnel through here, so
// leaving an edited project always offers Save/Discard/Cancel.
async function onHashChange(): Promise<void> {
  if (reverting) {
    reverting = false;
    return;
  }
  const target = window.location.hash || '#/';
  if (target === currentHash) return;
  if (!(await editSession.leave())) {
    // Cancelled — restore the URL without re-guarding or re-routing.
    reverting = true;
    window.location.hash = currentHash;
    return;
  }
  currentHash = target;
  await route();
}

function navigate(hash: string): void {
  const h = hash || '#/';
  if ((window.location.hash || '#/') === h) {
    void route(); // same hash — re-run manually (hashchange won't fire)
  } else {
    window.location.hash = h; // → onHashChange (guarded)
  }
}

// === Projects list ===

async function showList(): Promise<void> {
  showOnly(listSection);
  teardownPlayer();
  projectGrid.innerHTML = '';
  let projects: ProjectSummary[];
  try {
    projects = await api.listProjects();
  } catch (err) {
    projectGrid.textContent = `Failed to load projects: ${errMsg(err)}`;
    return;
  }
  emptyProjects.hidden = projects.length > 0;
  for (const p of projects) {
    projectGrid.appendChild(renderCard(p));
  }
}

function renderCard(p: ProjectSummary): HTMLElement {
  const card = document.createElement('div');
  card.className = 'project-card';

  const thumb = document.createElement('img');
  thumb.className = 'thumb';
  thumb.src = p.thumbnail;
  thumb.alt = '';
  thumb.loading = 'lazy';
  thumb.addEventListener('click', () => navigate(`#/p/${encodeURIComponent(p.video_id)}`));
  card.appendChild(thumb);

  const body = document.createElement('div');
  body.className = 'card-body';

  const title = document.createElement('div');
  title.className = 'card-title';
  title.textContent = p.title ?? p.video_id;
  title.addEventListener('click', () => navigate(`#/p/${encodeURIComponent(p.video_id)}`));
  body.appendChild(title);

  const stats = document.createElement('div');
  stats.className = 'card-stats muted';
  const bpm = p.tempo_bpm ? `${p.tempo_bpm.toFixed(0)} BPM · ` : '';
  stats.textContent = `${bpm}${p.n_bars} bars · ${p.n_notes} notes`;
  body.appendChild(stats);

  if (p.updated_at) {
    const updated = document.createElement('div');
    updated.className = 'card-updated muted';
    updated.textContent = `updated ${formatDate(p.updated_at)}`;
    body.appendChild(updated);
  }

  card.appendChild(body);

  const del = document.createElement('button');
  del.className = 'card-delete';
  del.title = 'Delete project';
  del.textContent = '✕';
  del.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!confirm(`Delete "${p.title ?? p.video_id}"? The transcription is removed; the cached audio stays.`)) return;
    try {
      await api.deleteProject(p.video_id);
      card.remove();
      if (projectGrid.children.length === 0) emptyProjects.hidden = false;
    } catch (err) {
      alert(`Delete failed: ${errMsg(err)}`);
    }
  });
  card.appendChild(del);

  return card;
}

// === New transcription + stepped progress ===

// Pipeline stages shown as a checklist. Each maps to the backend log line(s)
// that indicate it finished (messages are emitted after a stage completes),
// so seeing a stage's keyword marks it — and everything before it — done, and
// advances the next stage to "active".
interface StepDef {
  label: string;
  doneWhen: string[];
}

function buildSteps(): StepDef[] {
  return [
    { label: 'Fetch audio from YouTube', doneWhen: ['loaded ', 'loading pipeline'] },
    { label: 'Separate drums (Demucs)', doneWhen: ['[separator'] },
    { label: 'Transcribe hits (ADTOF)', doneWhen: ['[transcriber'] },
    { label: 'Split kit sub-stems (DrumSep)', doneWhen: ['[substem'] },
    { label: 'Tell apart hi-hats, cymbals & toms', doneWhen: ['[expander'] },
    { label: 'Track beats & tempo', doneWhen: ['[beats'] },
    { label: 'Quantize to the grid', doneWhen: ['[quantizer'] },
  ];
}

type StepStatus = 'pending' | 'active' | 'done' | 'failed';
let stepDefs: StepDef[] = [];
let stepEls: HTMLLIElement[] = [];
let stepState: StepStatus[] = [];

function renderSteps(defs: StepDef[]): void {
  stepDefs = defs;
  stepEls = [];
  stepState = [];
  progressSteps.innerHTML = '';
  for (const def of defs) {
    const li = document.createElement('li');
    li.className = 'step';
    li.dataset.status = 'pending';
    const icon = document.createElement('span');
    icon.className = 'step-icon';
    const label = document.createElement('span');
    label.className = 'step-label';
    label.textContent = def.label;
    li.append(icon, label);
    progressSteps.appendChild(li);
    stepEls.push(li);
    stepState.push('pending');
  }
  if (defs.length) setStep(0, 'active');
  updateBar();
}

function setStep(i: number, status: StepStatus): void {
  stepState[i] = status;
  stepEls[i]!.dataset.status = status;
}

function updateBar(): void {
  const done = stepState.filter((s) => s === 'done').length;
  progressBarFill.style.width = `${(done / Math.max(1, stepDefs.length)) * 100}%`;
}

function onProgressMsg(msg: string): void {
  progressDetail.textContent = msg;
  appendProgress(msg);
  for (let i = stepDefs.length - 1; i >= 0; i--) {
    if (stepDefs[i]!.doneWhen.some((k) => msg.includes(k))) {
      for (let j = 0; j <= i; j++) if (stepState[j] !== 'done') setStep(j, 'done');
      if (i + 1 < stepDefs.length && stepState[i + 1] === 'pending') setStep(i + 1, 'active');
      updateBar();
      break;
    }
  }
}

function allStepsDone(): void {
  stepDefs.forEach((_, i) => setStep(i, 'done'));
  updateBar();
}

function failActiveStep(): void {
  const i = stepState.indexOf('active');
  if (i >= 0) setStep(i, 'failed');
}

urlForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = (byId('audio-url') as HTMLInputElement).value.trim();
  if (!url) return;

  progressTitle.textContent = 'Transcribing…';
  progressDetail.textContent = 'Submitting…';
  progressLog.textContent = '';
  renderSteps(buildSteps());
  showOnly(progressSection);

  let resp: api.TranscribeResponse;
  try {
    resp = await api.startTranscribe(url);
  } catch (err) {
    failActiveStep();
    progressDetail.textContent = `Failed to start: ${errMsg(err)}`;
    return;
  }

  if (resp.status === 'exists') {
    navigate(`#/p/${encodeURIComponent(resp.project.video_id)}`);
    return;
  }

  activeSource = api.streamJob(resp.job_id, {
    onProgress: onProgressMsg,
    onResult: (project) => {
      activeSource = null;
      allStepsDone();
      navigate(`#/p/${encodeURIComponent(project.video_id)}`);
    },
    onFailure: (error) => {
      activeSource = null;
      failActiveStep();
      progressDetail.textContent = `Failed: ${error}`;
    },
  });
});

let activeSource: EventSource | null = null;

cancelBtn.addEventListener('click', () => {
  if (activeSource) {
    activeSource.close();
    activeSource = null;
  }
  progressDetail.textContent = 'Canceled — the backend job keeps running until it finishes.';
  navigate('#/');
});

function appendProgress(msg: string): void {
  progressLog.textContent += msg + '\n';
  progressLog.scrollTop = progressLog.scrollHeight;
}

// === Project view ===

let currentPlayer: PlayerHandle | null = null;
let currentStemPlayer: PlayerHandle | null = null;
let currentDrumlessPlayer: PlayerHandle | null = null;

// Keyboard transport target for the project view — set while a player is mounted,
// closed over the live `active` player so it follows source switches. The global
// keydown listener (see boot) is a no-op when this is null (list/progress views).
let activeTransport: { toggle: () => void; skip: (delta: number) => void } | null = null;
const KEY_SKIP_SECONDS = 5;

function teardownPlayer(): void {
  for (const p of [currentPlayer, currentStemPlayer, currentDrumlessPlayer]) p?.destroy();
  currentPlayer = null;
  currentStemPlayer = null;
  currentDrumlessPlayer = null;
  activeTransport = null;
}

async function showProject(videoId: string, opts?: { edit?: boolean }): Promise<void> {
  showOnly(projectSection);
  teardownPlayer();
  byId('meta').textContent = 'Loading…';
  byId('score').innerHTML = '';
  byId('raw').textContent = '';
  byId('player-wrap').hidden = true;

  let project: Project;
  try {
    project = await api.getProject(videoId);
  } catch (err) {
    byId('meta').textContent = `Failed to load project: ${errMsg(err)}`;
    return;
  }

  const events = project.notation;
  const ts = events.time_signature;
  const titleBits = [
    project.source?.title,
    `${events.tempo_bpm.toFixed(1)} BPM`,
    `${ts.numerator}/${ts.denominator}`,
    `${events.bars.length} bars`,
  ];
  byId('meta').textContent = titleBits.filter(Boolean).join(' · ');
  const model = renderScore(byId('score'), events);
  // Print/PDF gets its own denser engraving. Rebuild it right before printing
  // (button or Cmd+P) so it reflects in-place edits made since load.
  printEvents = events;
  printTitle = project.source?.title;
  byId('raw').textContent = JSON.stringify(events, null, 2);

  const sync = new SyncController(model);
  // Persisted verified selections (the user layer). edit.ts mutates this array
  // in place as selections are committed; the fix-the-rest launcher reads the
  // same reference to know whether there's anything to learn from.
  const selections = (project.selections ?? []) as unknown as api.Selection[];
  const editHandle = setupEditing({
    project,
    notation: events,
    model,
    sync,
    editToggle: byId('edit-toggle') as HTMLButtonElement,
    saveBtn: byId('save-btn') as HTMLButtonElement,
    scoreEl: byId('score'),
    selections,
    // Raw base notation, so removing a selection reverts its region to it.
    base: (project.base_notation ?? project.notation) as Notation,
    // Left-panel container the editing controls render into.
    editPanel: byId('edit-panel'),
  });
  await setupPlayback(project, model, sync);
  setupTuningPanel(project, events, editHandle);
  setupFixTheRest({
    project,
    editHandle,
    selections,
    reload: () => { void showProject(project.video_id, { edit: true }); },
  });
  // Re-enter edit mode after a rebuild requested it (e.g. accepting/discarding a
  // re-tune, which happens from edit mode) so the verified sections stay visible
  // instead of dropping the user to the plain view.
  if (opts?.edit) (byId('edit-toggle') as HTMLButtonElement).click();
}

// Wire the "Tune" toggle + manual params panel (Phase 1). The panel lives in the
// left column; toggling reveals it. Preview renders THROUGH the edit layer (via
// the EditHandle) so the user's verified sections stay overlaid and the delta is
// visible; Discard reverts in place, Accept reloads so sync/edit rebind cleanly.
function setupTuningPanel(project: Project, events: Notation, editHandle: EditHandle): void {
  const toggle = byId('tune-toggle') as HTMLButtonElement;
  const panel = byId('tuning-panel');
  // The panel + toggle are shared DOM across navigation — reset per project so a
  // stale `ready` flag doesn't skip re-init for the newly-opened project.
  panel.hidden = true;
  delete panel.dataset.ready;
  panel.innerHTML = '';
  toggle.classList.remove('active');

  const close = (): void => {
    panel.hidden = true;
    toggle.classList.remove('active');
  };
  toggle.onclick = () => {
    const show = panel.hidden;
    panel.hidden = !show;
    toggle.classList.toggle('active', show);
    if (show && !panel.dataset.ready) {
      setupTuning({
        project,
        notation: events,
        panel,
        // Tuning is gated to edit mode, so the score is in the grid layout.
        // Route the preview through the edit layer: the handle composes the
        // re-tuned base with the user's verified selections (kept overlaid),
        // redraws in place — no reload, so no scroll jump — and returns the diff
        // for the summary. clearPreview reverts to the current effective view.
        renderPreview: (n) => editHandle.preview(n),
        clearPreview: () => editHandle.clearPreview(),
        // Accept runs a PUT that rewrites the base + reconciles selections, so
        // reload to rebind sync/edit against the new project cleanly. Re-tune
        // runs from edit mode; stay there so verified sections stay visible.
        reload: () => { void showProject(project.video_id, { edit: true }); },
        onClose: close,
      });
      panel.dataset.ready = '1';
    }
  };
}

interface LoopState {
  enabled: boolean;
  lengthSecs: number;
  start: number;
  end: number;
}

async function setupPlayback(
  project: Project,
  _model: ReturnType<typeof renderScore>,
  sync: SyncController,
): Promise<void> {
  const playBtn = byId('playpause-btn') as HTMLButtonElement;
  const back10 = byId('back10-btn') as HTMLButtonElement;
  const fwd10 = byId('fwd10-btn') as HTMLButtonElement;
  const loopToggle = byId('loop-toggle') as HTMLInputElement;
  const loopSecs = byId('loop-secs') as HTMLInputElement;
  const volume = byId('volume') as HTMLInputElement;
  const timeEl = byId('playhead-time');

  const videoId = project.source?.video_id ?? project.video_id;
  if (!videoId) return;

  byId('player-wrap').hidden = false;
  sync.onSeek = (t) => active?.seekTo(t);

  const loop: LoopState = {
    enabled: false,
    lengthSecs: Number(loopSecs.value) || 5,
    start: 0,
    end: 0,
  };

  // The currently-driving player. Task 3 swaps this between YouTube and the
  // drum-stem audio element via bindPlayer().
  let active: PlayerHandle | null = null;

  // Derive the label from the real player state rather than trusting each
  // state-change event to arrive — YouTube's buffering→playing sequence can
  // otherwise leave the button stuck on "Play". Called on every tick (while
  // playing) and on state changes, so it self-heals.
  const refreshPlayBtn = (): void => {
    const label = active?.isPlaying() ? '❚❚ Pause' : '▶︎ Play';
    if (playBtn.textContent !== label) playBtn.textContent = label;
  };

  const handleTick = (t: number): void => {
    refreshPlayBtn();
    // Loop enforcement: when past the region end, jump back to its start.
    if (loop.enabled && active && t >= loop.end - 0.02) {
      active.seekTo(loop.start);
      sync.update(loop.start);
      timeEl.textContent = formatTime(loop.start);
      return;
    }
    sync.update(t);
    timeEl.textContent = formatTime(t);
  };

  function bindPlayer(player: PlayerHandle): void {
    active = player;
    player.onTick(handleTick);
    player.onStateChange(refreshPlayBtn);
    player.setVolume(Number(volume.value));
  }

  let ytPlayer: PlayerHandle;
  try {
    ytPlayer = await createYouTubePlayer(byId('player'), videoId);
  } catch {
    // Player failed to load (offline, blocked) — score still works statically.
    return;
  }
  currentPlayer = ytPlayer;
  bindPlayer(ytPlayer);

  // Alternate audio sources — offered only when the backend has the track.
  //   stem     = isolated drums (drums.wav)
  //   drumless = backing track, mix minus drums (drumless.wav)
  type Source = 'youtube' | 'stem' | 'drumless';
  const radio = (v: Source): HTMLInputElement | null =>
    document.querySelector<HTMLInputElement>(`input[name="source"][value="${v}"]`);
  const audioPlayers: Partial<Record<Source, PlayerHandle>> = {};

  // The radios are shared DOM that persists across navigation, so reset the
  // selector to YouTube for each project — otherwise a prior pick sticks even
  // though playback restarted on the full mix.
  const avail: Record<Source, boolean> = {
    youtube: true,
    stem: !!project.has_stem,
    drumless: !!project.has_drumless,
  };
  for (const kind of ['youtube', 'stem', 'drumless'] as Source[]) {
    const el = radio(kind);
    if (!el) continue;
    el.checked = kind === 'youtube';
    el.disabled = !avail[kind];
    el.closest('label')?.classList.toggle('disabled', !avail[kind]);
  }

  const audioUrl: Record<Exclude<Source, 'youtube'>, string> = {
    stem: `/projects/${encodeURIComponent(videoId)}/drums.wav`,
    drumless: `/projects/${encodeURIComponent(videoId)}/drumless.wav`,
  };
  const audioEl: Record<Exclude<Source, 'youtube'>, string> = {
    stem: 'stem-audio',
    drumless: 'drumless-audio',
  };

  function playerFor(kind: Source): PlayerHandle {
    if (kind === 'youtube') return ytPlayer;
    if (!audioPlayers[kind]) {
      audioPlayers[kind] = createAudioPlayer(byId(audioEl[kind]) as HTMLAudioElement, audioUrl[kind]);
      if (kind === 'stem') currentStemPlayer = audioPlayers[kind]!;
      else currentDrumlessPlayer = audioPlayers[kind]!;
    }
    return audioPlayers[kind]!;
  }

  function switchSource(kind: Source): void {
    const from = active;
    const next = playerFor(kind);
    if (next === from) return;
    const wasPlaying = from?.isPlaying() ?? false;
    const t = from?.getCurrentTime() ?? 0;
    from?.pause();
    bindPlayer(next);
    next.seekTo(t);
    if (wasPlaying) next.play();
  }

  // Assign (not addEventListener) so re-opening a project replaces the handler
  // rather than stacking stale ones bound to already-destroyed players.
  for (const kind of ['youtube', 'stem', 'drumless'] as Source[]) {
    const el = radio(kind);
    if (el) el.onchange = () => { if (el.checked) switchSource(kind); };
  }

  // Enable controls.
  for (const btn of [playBtn, back10, fwd10]) btn.disabled = false;
  loopToggle.disabled = false;
  playBtn.textContent = '▶︎ Play';

  playBtn.onclick = () => active?.toggle();
  back10.onclick = () => active?.seekBy(-10);
  fwd10.onclick = () => active?.seekBy(10);

  // Expose the transport to the global keyboard handler. Reads `active` live so
  // space/←/→ always drive whichever source is currently selected.
  activeTransport = {
    toggle: () => active?.toggle(),
    skip: (delta) => active?.seekBy(delta),
  };

  const armLoop = (): void => {
    // Loop the X seconds ending at the current position.
    const end = active ? active.getCurrentTime() : 0;
    loop.end = end;
    loop.start = Math.max(0, end - loop.lengthSecs);
  };
  loopToggle.onchange = () => {
    loop.enabled = loopToggle.checked;
    if (loop.enabled) armLoop();
  };
  loopSecs.onchange = () => {
    loop.lengthSecs = Math.max(1, Number(loopSecs.value) || 5);
    if (loop.enabled) loop.start = Math.max(0, loop.end - loop.lengthSecs);
  };
  volume.oninput = () => active?.setVolume(Number(volume.value));
}

backBtn.addEventListener('click', () => navigate('#/'));
// The notation the print copy is built from — set when a project opens.
let printEvents: Parameters<typeof renderPrintScore>[1] | null = null;
let printTitle: string | undefined;
let titleBeforePrint = document.title;
window.addEventListener('beforeprint', () => {
  if (!printEvents) return;
  renderPrintScore(byId('print-score'), printEvents, printTitle);
  // "Save as PDF" names the file after document.title — use the song.
  titleBeforePrint = document.title;
  if (printTitle) document.title = cleanSongTitle(printTitle);
});
window.addEventListener('afterprint', () => {
  byId('print-score').innerHTML = '';
  document.title = titleBeforePrint;
});
pdfBtn.addEventListener('click', () => window.print());
// Settings: change the projects directory (optionally moving existing files),
// then refresh the list to reflect the new store.
settingsBtn.addEventListener('click', () => openSettings(() => void showList()));

// === Helpers ===

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

// === Boot ===

// Surface uncaught errors in the console with a clear prefix — makes runtime
// failures (e.g. during playback) visible in dev logs and screenshots.
window.addEventListener('error', (e) => {
  console.error('[sheetydrums] uncaught error:', e.message, e.error?.stack ?? '');
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('[sheetydrums] unhandled rejection:', e.reason);
});

// Warn on refresh / tab close / external navigation with unsaved edits. The
// browser only allows its own generic prompt here (no custom text, no async
// save), so this is a synchronous best-effort check.
window.addEventListener('beforeunload', (e) => {
  if (editSession.dirty) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// Keyboard transport for the project view: Space = play/pause, ←/→ = skip.
// Active only while a project player is mounted (activeTransport set). Ignores
// keystrokes aimed at form fields so inputs keep normal behavior; preventDefault
// stops Space from scrolling the page (or double-firing a focused button).
window.addEventListener('keydown', (e) => {
  if (!activeTransport || e.ctrlKey || e.metaKey || e.altKey) return;
  const el = e.target as HTMLElement | null;
  const tag = el?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
  if (e.key === ' ' || e.code === 'Space') {
    e.preventDefault();
    activeTransport.toggle();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    activeTransport.skip(-KEY_SKIP_SECONDS);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    activeTransport.skip(KEY_SKIP_SECONDS);
  }
});

// Draw the poo drummer into its spots (project view + progress screen).
injectPoo(byId('poo-doodle'), 'view');
injectPoo(byId('progress-poo'), 'prog');

window.addEventListener('hashchange', () => void onHashChange());
void route();
