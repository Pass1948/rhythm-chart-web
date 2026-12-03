import { primaryRole, roleSustainEndMs, SLIDE_CONTINUITY_MS } from '../analysis/candidateEvidence.ts';
import type { AnalysisStructure, Candidate } from '../analysis/types.ts';
import { noteEndTick, ticksPerBar } from '../core/schema.ts';
import type { ChartNote, ChartV2, SlidePoint } from '../core/schema.ts';
import { readEditSlidePoints, toUnitySlidePoints } from '../core/slidePoints.ts';
import type { TimedSlidePoint } from '../core/slidePoints.ts';
import type { BpmMap } from '../core/timing.ts';
import { pyRound } from '../core/util.ts';
import { validateIssues } from '../core/validate.ts';
import { ONSET_WINDOW_MS } from './evidence.ts';
import { generationDifficultyKey, thumbIssues } from './rules.ts';
import type { ThumbRules } from './rules.ts';
import type { RepeatSpan } from './structure.ts';

const RECT_STRENGTH = 0.8;
const MAX_HOLD_HEADS = 4;
const SECTION_LIMIT = 2;

export interface AutomaticSlideStats {
  eligible_groups: number;
  slides: number;
  checkpoints: number;
  mirrored_repeats: number;
}

type Lane = SlidePoint['lane'];
type SongStructure = { sections: AnalysisStructure['sections']; repeats: readonly RepeatSpan[] };
type Hold = ChartNote & { type: 'hold'; lane: Lane; length_tick: number };
type Draft = { holds: Hold[]; note: ChartNote & { slide_points: SlidePoint[] } };

function isPlainHold(note: ChartNote): note is Hold {
  return note.type === 'hold' && (note.lane === 0 || note.lane === 1 || note.lane === 2 || note.lane === 3) &&
    Number.isInteger(note.length_tick) && note.length_tick! > 0 && !note.slide_points?.length;
}

function releaseWindowIsClear(notes: ChartNote[], draft: Draft, glitch: boolean, beat: number): boolean {
  const slide = draft.note;
  const tail = noteEndTick(slide);
  const hand = (lane: number) => lane < 2 ? 0 : 1;
  const startHand = hand(Number(slide.lane));
  const finalHand = hand(slide.slide_points.at(-1)!.lane);
  const crosses = slide.slide_points.some(point => hand(point.lane) !== startHand);
  return notes.every(other => {
    if (draft.holds.includes(other as Hold)) return true;
    const sameHandAtTail = typeof other.lane !== 'number' || hand(other.lane) === finalHand;
    if (sameHandAtTail && other.tick >= tail && other.tick < tail + beat / 4) return false;
    const during = other.tick < tail && (other.tick >= slide.tick || noteEndTick(other) > slide.tick);
    if (!during) return true;
    return glitch && !crosses && other.type === 'tap' && typeof other.lane === 'number' && hand(other.lane) !== startHand;
  });
}

function thumbSlideTimes(notes: ChartNote[], toMs: (tick: number) => number) {
  const times = new Map<ChartNote, TimedSlidePoint[]>();
  for (const note of notes) {
    if (!note.slide_points?.length) continue;
    const points = readEditSlidePoints(note, 4);
    if (typeof points === 'string') return undefined;
    const unity = toUnitySlidePoints(note, points, toMs);
    if (typeof unity === 'string') return undefined;
    times.set(note, unity.map(({ time_ms, lane, shape }) => ({ timeMs: time_ms, lane, shape })));
  }
  return times;
}

/** Merge existing, audio-backed holds and validate every accepted proposal transactionally. */
export function addAutomaticSlides(
  chart: ChartV2, map: BpmMap, evidence: ReadonlyMap<number, Candidate>, rules: ThumbRules,
  structure?: SongStructure,
  limits?: { endTick: number; rests: readonly { start: number; end: number }[] },
): { notes: ChartNote[]; stats: AutomaticSlideStats } {
  const diff = chart.difficulties[0]!;
  let notes = diff.notes;
  const stats = { eligible_groups: 0, slides: 0, checkpoints: 0, mirrored_repeats: 0 };
  const difficulty = generationDifficultyKey(diff.name);
  const glitch = difficulty === 'GLIITCH';
  const songLimit = glitch ? 8 : 4;
  if (difficulty !== 'HARD' && !glitch) return { notes, stats };

  const beat = map.resolution;
  const audioMs = (tick: number) => map.tickToMs(tick) + chart.song.audio_offset_ms;
  const toMs = (tick: number) => pyRound(audioMs(tick) + chart.song.decoder_delay_ms);
  const holds = notes.filter(isPlainHold).sort((a, b) => a.tick - b.tick || a.id - b.id);
  const holdsAt = new Map(holds.map((hold, index) => [hold.tick, index]));
  const used = new Set<number>();
  const sectionCounts = new Map<number, number>();
  const sections = structure?.sections ?? [];
  const repeats = structure?.repeats ?? [];

  const draftSlide = (group: Hold[], template?: Draft): Draft | undefined => {
    const first = group[0]!;
    const last = group.at(-1)!;
    const recorded = group.map(note => evidence.get(note.tick));
    const roles = recorded[0]?.roles;
    if (!roles) return undefined;
    const role = primaryRole(roles);
    for (const [i, note] of group.entries()) {
      const sound = recorded[i];
      const soundEnd = sound && roleSustainEndMs(sound);
      if (!sound?.roles || primaryRole(sound.roles) !== role || soundEnd === undefined ||
          Math.abs(sound.time_ms - audioMs(note.tick)) > ONSET_WINDOW_MS + 1e-9 ||
          soundEnd < audioMs(noteEndTick(note)) - 1) return undefined;
      const next = group[i + 1];
      if (next) {
        const gap = next.tick - noteEndTick(note);
        const nextAudio = recorded[i + 1]?.time_ms ?? Infinity;
        // Brief overlap can still be one continuous sound. Never discard an original tail.
        if (next.lane === note.lane || Math.abs(gap) > beat / 2 || noteEndTick(next) < noteEndTick(note) ||
            (roleSustainEndMs(sound, true) ?? -Infinity) <
              Math.max(nextAudio, audioMs(next.tick)) + SLIDE_CONTINUITY_MS) return undefined;
      }
    }
    const tailStep = beat / 4;
    const lastSoundEnd = roleSustainEndMs(recorded.at(-1)!)!;
    const soundTick = map.msToTick(lastSoundEnd - chart.song.audio_offset_ms);
    const tail = Math.max(noteEndTick(last),
      last.tick + tailStep * Math.floor((soundTick - last.tick + 1e-7) / tailStep));
    if (tail - last.tick < tailStep || audioMs(tail) - audioMs(last.tick) < 200 ||
        (limits && (tail > limits.endTick || limits.rests.some(rest => rest.end > last.tick && rest.start < tail))) ||
        (template && template.note.length_tick !== tail - first.tick)) return undefined;
    const lane = template ? (3 - Number(template.note.lane)) as Lane : first.lane;
    const points: SlidePoint[] = [];
    let previousLane = lane;
    let previousDirection = 0;
    let reversals = 0;
    let doubleSteps = 0;
    for (let i = 1; i < group.length; i++) {
      const prior = group[i - 1]!;
      const next = group[i]!;
      const afterFirst = i > 1;
      if (next.tick - prior.tick < (afterFirst && !glitch ? beat : beat / 2) ||
          audioMs(next.tick) - audioMs(prior.tick) < (afterFirst && !glitch ? 400 : 300)) return undefined;
      const templatePoint = template?.note.slide_points[i - 1];
      const target = templatePoint ? (3 - templatePoint.lane) as Lane : next.lane;
      const delta = target - previousLane;
      if (!delta || Math.abs(delta) > (glitch ? 2 : 1) || (!glitch && (lane < 2) !== (target < 2))) return undefined;
      if (Math.abs(delta) === 2 && ++doubleSteps > 1) return undefined;
      const direction = Math.sign(delta);
      if (previousDirection && direction !== previousDirection && ++reversals > (glitch ? 2 : 1)) return undefined;
      previousDirection = direction;
      previousLane = target;
      const offset_tick = next.tick - first.tick;
      const strong = recorded[i]!.strength >= RECT_STRENGTH;
      if (templatePoint && (offset_tick !== templatePoint.offset_tick || (templatePoint.shape === 'rect' && !strong))) return undefined;
      points.push({ lane: target, offset_tick, shape: templatePoint?.shape ?? (strong ? 'rect' : 'slant') });
    }
    return { holds: group, note: { ...first, lane, length_tick: tail - first.tick, slide_points: points } };
  };

  const sectionKey = (tick: number): number => {
    const time = audioMs(tick);
    const section = sections.find(row => row.start_ms <= time && time < row.end_ms);
    if (section) return section.start_ms;
    const entry = map.entryAt(tick);
    const width = 8 * ticksPerBar(entry.beats_per_bar, entry.beat_unit);
    return audioMs(entry.tick + Math.floor((tick - entry.tick) / width) * width);
  };
  const issueKey = (issue: { level: string; code: string; note_ids: number[] }) =>
    JSON.stringify([issue.level, issue.code, [...issue.note_ids].sort((a, b) => a - b)]);
  const chartIssues = (list: ChartNote[]) => validateIssues({ ...chart, difficulties: [{ ...diff, notes: list }] });
  let baseline: Set<string> | undefined;
  const accept = (draft: Draft, mirrored: boolean): boolean => {
    const key = sectionKey(draft.note.tick);
    if (stats.slides >= songLimit || (sectionCounts.get(key) ?? 0) >= SECTION_LIMIT ||
        draft.holds.some(note => used.has(note.id)) || !releaseWindowIsClear(notes, draft, glitch, beat)) return false;
    const ids = new Set(draft.holds.map(note => note.id));
    const proposed = notes.map(note => note.id === draft.note.id ? draft.note : note)
      .filter(note => note.id === draft.note.id || !ids.has(note.id))
      .sort((a, b) => a.tick - b.tick || Number(a.lane) - Number(b.lane));
    baseline ??= new Set(chartIssues(diff.notes).map(issueKey));
    if (chartIssues(proposed).some(issue => issue.note_ids.includes(draft.note.id) || !baseline!.has(issueKey(issue)))) return false;
    const timings = thumbSlideTimes(proposed, toMs);
    if (!timings || thumbIssues(proposed, map, chart.song.audio_offset_ms + chart.song.decoder_delay_ms, rules, timings).length) return false;
    notes = proposed;
    for (const id of ids) used.add(id);
    sectionCounts.set(key, (sectionCounts.get(key) ?? 0) + 1);
    stats.slides++;
    stats.checkpoints += draft.note.slide_points.length;
    if (mirrored) stats.mirrored_repeats++;
    return true;
  };

  const drafts: { draft: Draft; mirrors: Draft[] }[] = [];
  for (const [start, first] of holds.entries()) {
    if (repeats.some(span => span.start <= first.tick && first.tick < span.end)) continue;
    for (let length = Math.min(MAX_HOLD_HEADS, holds.length - start); length >= 2; length--) {
      const draft = draftSlide(holds.slice(start, start + length));
      if (!draft) continue;
      const mirrors = repeats.flatMap(span => {
        const sourceEnd = span.source + span.end - span.start;
        if (first.tick < span.source || noteEndTick(draft.note) > sourceEnd) return [];
        const delta = span.start - span.source;
        const targetIndex = holdsAt.get(first.tick + delta);
        if (targetIndex === undefined) return [];
        const target = holds.slice(targetIndex, targetIndex + length);
        if (target.length !== length || target.some((note, i) => note.tick !== draft.holds[i]!.tick + delta) ||
            noteEndTick(target.at(-1)!) > span.end) return [];
        const mirrored = draftSlide(target, draft);
        return mirrored ? [mirrored] : [];
      });
      drafts.push({ draft, mirrors });
    }
  }
  stats.eligible_groups = drafts.length;
  // Spend the conservative song quota on recognizably repeated shapes first.
  drafts.sort((a, b) => b.mirrors.length - a.mirrors.length ||
    a.draft.note.tick - b.draft.note.tick || b.draft.holds.length - a.draft.holds.length);
  for (const { draft, mirrors } of drafts) {
    if (stats.slides >= songLimit) break;
    if (accept(draft, false)) for (const mirror of mirrors) accept(mirror, true);
  }
  return { notes, stats };
}
