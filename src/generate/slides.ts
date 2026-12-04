import { primaryRole, roleSustainEndMs, SLIDE_CONTINUITY_MS } from '../analysis/candidateEvidence.ts';
import type { AnalysisStructure, Candidate } from '../analysis/types.ts';
import { fourKeyHand, noteEndTick, ticksPerBar } from '../core/schema.ts';
import type { ChartNote, ChartV2, SlidePoint } from '../core/schema.ts';
import { isSlideLane, readEditSlidePoints, SLIDE_HEAD_GAP_MS, SLIDE_WINDOW_MS, toUnitySlidePoints } from '../core/slidePoints.ts';
import type { TimedSlidePoint } from '../core/slidePoints.ts';
import { GridMap, type BpmMap } from '../core/timing.ts';
import { pyRound } from '../core/util.ts';
import { validateIssues } from '../core/validate.ts';
import { ONSET_WINDOW_MS } from './evidence.ts';
import { repeatedTapIssues } from './patterns.ts';
import { generationDifficultyKey, thumbIssues } from './rules.ts';
import type { ThumbRules } from './rules.ts';
import { CLOSE_REPEAT_SIMILARITY, type RepeatSpan } from './structure.ts';
import { absorptionDrafts } from './tapAbsorption.ts';

const RECT_STRENGTH = 0.8;
const MAX_HOLD_HEADS = 4;
const MAX_TAP_HEADS = 6;
const SECTION_LIMIT = 2;
const ABSORPTION_SONG_LIMIT = 2;
const SECONDARY_TAP_STRENGTH = 0.6;
const MAX_OMITTED_SECONDARY_TAPS = 4;

export interface AutomaticSlideStats {
  eligible_groups: number;
  slides: number;
  checkpoints: number;
  mirrored_repeats: number;
  sustained_slides: number;
  alternating_tap_slides: number;
  alternating_taps_converted: number;
  absorption_slides: {
    note_id: number;
    tick: number;
    absorbed_taps: { note_id: number; tick: number; lane: ChartNote['lane'] }[];
  }[];
}

type Lane = SlidePoint['lane'];
type SongStructure = { sections: AnalysisStructure['sections']; repeats: readonly RepeatSpan[] };
type Hold = ChartNote & { type: 'hold'; lane: Lane; length_tick: number };
type Draft = {
  replaced: ChartNote[];
  note: ChartNote & { slide_points: SlidePoint[] };
  omittedTaps?: ChartNote[];
  fromAlternatingTaps?: true;
  absorbedTaps?: ChartNote[];
};
type RepeatDraft = { span: RepeatSpan; draft: Draft; flip: number };
type SlideLimits = { endTick: number; rests: readonly { start: number; end: number }[]; holdPercent?: number };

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
    if (draft.replaced.includes(other)) return true;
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

/** Validate each proposed slide before replacing any ordinary notes. */
export function addAutomaticSlides(
  chart: ChartV2, map: BpmMap, evidence: ReadonlyMap<number, Candidate>, rules: ThumbRules,
  structure?: SongStructure,
  limits?: SlideLimits,
): { notes: ChartNote[]; stats: AutomaticSlideStats; omitted: ChartNote[] } {
  const diff = chart.difficulties[0]!;
  let notes = diff.notes;
  const stats: AutomaticSlideStats = { eligible_groups: 0, slides: 0, checkpoints: 0, mirrored_repeats: 0,
    sustained_slides: 0, alternating_tap_slides: 0, alternating_taps_converted: 0, absorption_slides: [] };
  const omitted: ChartNote[] = [];
  const difficulty = generationDifficultyKey(diff.name);
  const glitch = difficulty === 'GLIITCH';
  const songLimit = glitch ? 8 : 4;
  const holdPercent = limits?.holdPercent ?? 0;
  if (difficulty !== 'HARD' && !glitch) return { notes, stats, omitted };

  const beat = map.resolution;
  const audioMs = (tick: number) => map.tickToMs(tick) + chart.song.audio_offset_ms;
  const toMs = (tick: number) => pyRound(audioMs(tick) + chart.song.decoder_delay_ms);
  const holds = notes.filter(isPlainHold).sort((a, b) => a.tick - b.tick || a.id - b.id);
  const holdsAt = new Map(holds.map((hold, index) => [hold.tick, index]));
  const used = new Set<number>();
  const sectionCounts = new Map<number, number>();
  const sections = structure?.sections ?? [];
  const repeats = structure?.repeats ?? [];
  const closeRepeats = repeats.filter(span => (span.similarity ?? 0) >= CLOSE_REPEAT_SIMILARITY);
  const assignedHeads = new Set(diff.notes.map(note => `${note.tick}:${note.lane}`));
  const inSpan = (tick: number, start: number, end: number) => start <= tick && tick < end;
  const sourceEnd = (span: RepeatSpan) => span.source + span.end - span.start;
  const repeatFlip = (span: RepeatSpan, originalLane: number, targetLane: number) => {
    if (span.similarity === undefined) return 3;
    const flip = originalLane ^ targetLane;
    if (span.similarity >= CLOSE_REPEAT_SIMILARITY) return flip === 0 ? flip : undefined;
    return flip === 2 ? undefined : flip;
  };
  const isCloseCopy = ({ tick, lane }: ChartNote) => closeRepeats.some(span =>
    inSpan(tick, span.start, span.end) && assignedHeads.has(`${tick - span.start + span.source}:${lane}`));
  const tailStep = beat / 4;
  const soundTail = (tick: number, end: number) => {
    const endTick = map.msToTick(end - chart.song.audio_offset_ms);
    return tick + tailStep * Math.floor((endTick - tick + 1e-7) / tailStep);
  };
  const fitsRange = (start: number, tail: number) =>
    !limits || (tail <= limits.endTick && !limits.rests.some(rest => rest.end > start && rest.start < tail));
  const fitsTail = (point: number, tail: number) => tail - point >= tailStep && audioMs(tail) - audioMs(point) >= 200;

  const draftSlide = (group: Hold[], template?: Draft, flip = 0): Draft | undefined => {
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
    const lastSoundEnd = roleSustainEndMs(recorded.at(-1)!)!;
    const tail = Math.max(noteEndTick(last), soundTail(last.tick, lastSoundEnd));
    if (!fitsTail(last.tick, tail) || !fitsRange(last.tick, tail) ||
        (template && template.note.length_tick !== tail - first.tick)) return undefined;
    const lane = template ? (Number(template.note.lane) ^ flip) as Lane : first.lane;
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
      const target = templatePoint ? (templatePoint.lane ^ flip) as Lane : next.lane;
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
    return { replaced: group, note: { ...first, lane, length_tick: tail - first.tick, slide_points: points } };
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
  const sameShape = (source: Draft, target: Draft, flip: number) => source.note.length_tick === target.note.length_tick &&
    (Number(source.note.lane) ^ flip) === Number(target.note.lane) &&
    source.note.slide_points.length === target.note.slide_points.length &&
    source.note.slide_points.every(({ lane, offset_tick, shape }, i) => {
      const point = target.note.slide_points[i]!;
      return (lane ^ flip) === point.lane && offset_tick === point.offset_tick && shape === point.shape;
    });
  const chartIssues = (list: ChartNote[]) => validateIssues({ ...chart, difficulties: [{ ...diff, notes: list }] });
  const jackIssues = (list: ChartNote[]) => repeatedTapIssues(list, evidence, beat);
  const jackKey = ({ code, note_ids }: ReturnType<typeof jackIssues>[number]) => [code, ...note_ids].join(':');
  let originalJackIssues: Set<string> | undefined;
  let baseline: Set<string> | undefined;
  const accept = (batch: readonly { draft: Draft; flip: number }[]): boolean => {
    if (stats.slides + batch.length > songLimit) return false;
    if (stats.absorption_slides.length + batch.filter(({ draft }) => draft.absorbedTaps).length > ABSORPTION_SONG_LIMIT) return false;
    let proposed = notes;
    const additions = new Map<number, number>();
    const replaced = new Set<number>();
    for (const { draft } of batch) {
      const key = sectionKey(draft.note.tick);
      const sectionTotal = (additions.get(key) ?? 0) + (sectionCounts.get(key) ?? 0);
      if (sectionTotal >= SECTION_LIMIT || draft.replaced.some(({ id }) => used.has(id) || replaced.has(id)) ||
          !releaseWindowIsClear(proposed, draft, glitch, beat)) return false;
      const ids = new Set(draft.replaced.map(note => note.id));
      proposed = proposed.map(note => note.id === draft.note.id ? draft.note : note)
        .filter(note => note.id === draft.note.id || !ids.has(note.id))
        .sort((a, b) => a.tick - b.tick || Number(a.lane) - Number(b.lane));
      const fromTaps = draft.fromAlternatingTaps || draft.absorbedTaps;
      if ((draft.omittedTaps || (fromTaps && limits?.holdPercent !== undefined)) &&
          proposed.filter(note => note.type === 'hold').length > proposed.length * holdPercent / 100) return false;
      if (glitch) {
        originalJackIssues ??= new Set(jackIssues([...diff.notes].sort((a, b) => a.tick - b.tick)).map(jackKey));
        if (jackIssues(proposed).some(issue => !originalJackIssues!.has(jackKey(issue)))) return false;
      }
      baseline ??= new Set(chartIssues(diff.notes).map(issueKey));
      if (chartIssues(proposed).some(issue => issue.note_ids.includes(draft.note.id) || !baseline!.has(issueKey(issue)))) return false;
      const timings = thumbSlideTimes(proposed, toMs);
      if (!timings || thumbIssues(proposed, map, chart.song.audio_offset_ms + chart.song.decoder_delay_ms, rules, timings).length) return false;
      for (const id of ids) replaced.add(id);
      additions.set(key, (additions.get(key) ?? 0) + 1);
    }
    notes = proposed;
    for (const id of replaced) used.add(id);
    for (const [key, count] of additions) sectionCounts.set(key, (sectionCounts.get(key) ?? 0) + count);
    for (const { draft, flip } of batch) {
      stats.slides++;
      stats.checkpoints += draft.note.slide_points.length;
      if (flip === 3) stats.mirrored_repeats++;
      if (draft.fromAlternatingTaps) {
        stats.alternating_tap_slides++;
        stats.alternating_taps_converted += draft.replaced.length;
      }
      if (draft.omittedTaps) {
        stats.sustained_slides++;
        omitted.push(...draft.omittedTaps);
      }
      if (draft.absorbedTaps) {
        omitted.push(...draft.absorbedTaps);
        stats.absorption_slides.push({ note_id: draft.note.id, tick: draft.note.tick,
          absorbed_taps: draft.absorbedTaps.map(note => ({ note_id: note.id, tick: note.tick, lane: note.lane })) });
      }
    }
    return true;
  };
  const acceptWithRepeats = (draft: Draft, matches: readonly RepeatDraft[]) => {
    const required = closeRepeats.filter(span => inSpan(draft.note.tick, span.source, sourceEnd(span)) &&
      assignedHeads.has(`${draft.note.tick + span.start - span.source}:${draft.note.lane}`));
    const copies = matches.filter(match => required.includes(match.span));
    // Commit an exact copy and its source together, including their omissions and quota usage.
    if (copies.length !== required.length || !accept([{ draft, flip: 0 }, ...copies])) return;
    for (const match of matches) if (!required.includes(match.span)) accept([match]);
  };

  const drafts: { draft: Draft; matches: RepeatDraft[] }[] = [];
  for (const [start, first] of holds.entries()) {
    if (repeats.some(span => span.start <= first.tick && first.tick < span.end)) continue;
    for (let length = Math.min(MAX_HOLD_HEADS, holds.length - start); length >= 2; length--) {
      const draft = draftSlide(holds.slice(start, start + length));
      if (!draft) continue;
      const matches = repeats.flatMap(span => {
        if (first.tick < span.source || noteEndTick(draft.note) > sourceEnd(span)) return [];
        const delta = span.start - span.source;
        const targetIndex = holdsAt.get(first.tick + delta);
        if (targetIndex === undefined) return [];
        const target = holds.slice(targetIndex, targetIndex + length);
        if (target.length !== length || target.some((note, i) => note.tick !== draft.replaced[i]!.tick + delta) ||
            noteEndTick(target.at(-1)!) > span.end) return [];
        const flip = repeatFlip(span, first.lane, target[0]!.lane);
        if (flip === undefined || (span.similarity !== undefined &&
          target.some((note, i) => note.lane !== (Number(draft.replaced[i]!.lane) ^ flip)))) return [];
        const match = draftSlide(target, draft, flip);
        return match ? [{ span, draft: match, flip }] : [];
      });
      drafts.push({ draft, matches });
    }
  }
  stats.eligible_groups = drafts.length;
  // Spend the conservative song quota on recognizably repeated shapes first.
  drafts.sort((a, b) => b.matches.length - a.matches.length ||
    a.draft.note.tick - b.draft.note.tick || b.draft.replaced.length - a.draft.replaced.length);
  for (const { draft, matches } of drafts) {
    if (stats.slides >= songLimit) break;
    acceptWithRepeats(draft, matches);
  }
  if (holdPercent > 0 && stats.slides < songLimit) {
    const sustainedDrafts = new Map<number, Draft[]>();
    const assigned = [...notes].sort((a, b) => a.tick - b.tick);
    for (const head of assigned) {
      if (head.slide_points?.length || typeof head.lane !== 'number' || used.has(head.id)) continue;
      const sound = evidence.get(head.tick);
      if (!sound?.roles || Math.abs(sound.time_ms - audioMs(head.tick)) > ONSET_WINDOW_MS + 1e-9) continue;
      const role = primaryRole(sound.roles);
      if (role === 'perc') continue;
      const ordinaryEnd = roleSustainEndMs(sound);
      const tails = new Set([ordinaryEnd, roleSustainEndMs(sound, true)]);
      const headDrafts: Draft[] = [];
      for (const end of tails) {
        if (end === undefined) continue;
        const tail = soundTail(head.tick, end);
        if (tail < noteEndTick(head) || audioMs(tail) - audioMs(head.tick) > rules.maxHold || !fitsRange(head.tick, tail)) continue;
        const occupied = assigned.filter(note => note.id !== head.id && note.tick >= head.tick && note.tick < tail);
        const weakSecondaryTap = (note: ChartNote) => {
          const other = evidence.get(note.tick);
          return note.type === 'tap' && note.tick !== head.tick && other?.roles &&
            other.strength < SECONDARY_TAP_STRENGTH && primaryRole(other.roles) !== role &&
            !occupied.some(peer => peer.id !== note.id && peer.tick === note.tick);
        };
        for (const lane of [head.lane as Lane, (3 - head.lane) as Lane]) {
          const blocked = occupied.filter(note => !glitch || note.type !== 'tap' ||
            typeof note.lane !== 'number' || (note.lane < 2) === (lane < 2));
          if (occupied.some(note => note.tick === head.tick) || blocked.some(note => note.type !== 'tap')) continue;
          const firstLane = (lane ^ 1) as Lane;
          const pointTicks = new Set(blocked.filter(note => {
            const attack = evidence.get(note.tick);
            return attack && Math.abs(attack.time_ms - audioMs(note.tick)) <= ONSET_WINDOW_MS + 1e-9;
          }).map(note => note.tick));
          // The analyzer only supplies a longer estimate when the same sound survives a reattack.
          if (ordinaryEnd !== undefined && end >= ordinaryEnd + SLIDE_CONTINUITY_MS) {
            pointTicks.add(map.msToTickInt(ordinaryEnd - chart.song.audio_offset_ms));
          }
          for (const [index, entry] of map.entries.entries()) {
            const start = Math.max(head.tick + beat / 2, entry.tick);
            const endTick = Math.min(tail, map.entries[index + 1]?.tick ?? Infinity);
            for (let tick = entry.tick + Math.ceil((start - entry.tick) / beat) * beat; tick < endTick; tick += beat) {
              pointTicks.add(tick);
            }
          }
          const points: SlidePoint[] = [...pointTicks].sort((a, b) => a - b)
            .filter(tick => tick - head.tick >= beat / 2 && audioMs(tick) - audioMs(head.tick) >= 300 && fitsTail(tick, tail))
            .map(tick => {
              const attack = evidence.get(tick);
              const strong = attack && attack.strength >= RECT_STRENGTH &&
                Math.abs(attack.time_ms - audioMs(tick)) <= ONSET_WINDOW_MS + 1e-9;
              return { lane: firstLane, offset_tick: tick - head.tick, shape: strong ? 'rect' : 'slant' };
            });
          for (const [i, point] of points.entries()) {
            const next = points.slice(i + 1).filter(candidate => {
              const gap = candidate.offset_tick - point.offset_tick;
              return gap >= (glitch ? beat / 2 : beat) &&
                audioMs(head.tick + candidate.offset_tick) - audioMs(head.tick + point.offset_tick) >= (glitch ? 300 : 400);
            });
            for (const path of [[point], ...next.map(candidate => [point, { ...candidate, lane }])]) {
              const displaced = blocked.filter(note => !path.some(p => head.tick + p.offset_tick === note.tick));
              if (displaced.length > MAX_OMITTED_SECONDARY_TAPS || displaced.some(note => !weakSecondaryTap(note))) continue;
              headDrafts.push({ replaced: [head, ...blocked], omittedTaps: displaced,
                note: { ...head, type: 'hold', lane, length_tick: tail - head.tick, slide_points: path } });
            }
          }
        }
      }
      if (headDrafts.length) sustainedDrafts.set(head.tick, headDrafts);
    }

    const cost = (draft: Draft) => draft.omittedTaps?.length ?? 0;
    const proposals = [...sustainedDrafts.values()].flat().flatMap(draft => {
      if (draft.note.lane !== draft.replaced[0]!.lane) return []; // Only a repeat can mirror the original head.
      const tick = draft.note.tick;
      if (isCloseCopy(draft.note) || repeats.some(span => !closeRepeats.includes(span) && inSpan(tick, span.start, span.end) &&
        sustainedDrafts.has(tick - span.start + span.source))) return [];
      const matches = repeats.flatMap(span => {
        if (tick < span.source || noteEndTick(draft.note) > sourceEnd(span)) return [];
        const targets = sustainedDrafts.get(tick + span.start - span.source) ?? [];
        for (const target of targets) {
          const flip = repeatFlip(span, Number(draft.note.lane), Number(target.replaced[0]!.lane));
          if (flip !== undefined && sameShape(draft, target, flip)) return [{ span, draft: target, flip }];
        }
        return [];
      });
      return [{ draft, matches }];
    });
    proposals.sort((a, b) => b.matches.length - a.matches.length || cost(a.draft) - cost(b.draft) ||
      b.draft.note.slide_points.length - a.draft.note.slide_points.length || a.draft.note.tick - b.draft.note.tick);
    for (const { draft, matches } of proposals) {
      if (stats.slides >= songLimit) break;
      acceptWithRepeats(draft, matches);
    }
  }
  if (stats.slides === songLimit || limits?.holdPercent === 0) return { notes, stats, omitted };

  const ordered = [...notes].sort((a, b) => a.tick - b.tick || a.id - b.id);
  const onsetTaps = new Map(ordered.filter((note, i) => note.type === 'tap' && isSlideLane(note.lane) &&
    ordered[i - 1]?.tick !== note.tick && ordered[i + 1]?.tick !== note.tick).map(note => [note.tick, note]));
  const tapEvidence = (note: ChartNote) => {
    const sound = evidence.get(note.tick);
    return sound?.roles && Math.abs(sound.time_ms - audioMs(note.tick)) <= ONSET_WINDOW_MS + 1e-9 ? sound : undefined;
  };
  const tapDrafts = new Map<number, Draft[]>();
  // A hand-specific stream can bridge an opposite-hand tap only if the S8 occupancy check admits it.
  const tracks = glitch ? [ordered, ...[0, 1].map(hand =>
    ordered.filter(note => typeof note.lane === 'number' && fourKeyHand(note.lane) === hand))] : [ordered];
  for (const track of tracks) {
    for (const [start, head] of track.entries()) {
      if (onsetTaps.get(head.tick) !== head) continue;
      const opening = tapEvidence(head);
      if (!opening?.roles) continue;
      const role = primaryRole(opening.roles);
      const section = sectionKey(head.tick);
      const points: SlidePoint[] = [];
      let direction = 0;
      let turns = 0;
      for (let index = start + 1; index < Math.min(track.length, start + MAX_TAP_HEADS); index++) {
        const tap = track[index]!;
        const previous = track[index - 1]!;
        const sound = tapEvidence(tap);
        if (onsetTaps.get(tap.tick) !== tap || !isSlideLane(tap.lane) || !sound?.roles ||
            primaryRole(sound.roles) !== role || sectionKey(tap.tick) !== section) break;
        const step = tap.lane - Number(previous.lane);
        const minimum = points.length ? 2 * SLIDE_WINDOW_MS : SLIDE_HEAD_GAP_MS;
        if (Math.abs(step) !== 1 || (!glitch && fourKeyHand(tap.lane) !== fourKeyHand(Number(head.lane))) ||
            tap.tick - previous.tick > beat || toMs(tap.tick) - toMs(previous.tick) <= minimum) break;
        if (direction && step !== direction && ++turns > (glitch ? 2 : 1)) break;
        direction = step;
        points.push({ lane: tap.lane, offset_tick: tap.tick - head.tick, shape: sound.strength >= RECT_STRENGTH ? 'rect' : 'slant' });
        const tail = tap.tick + Math.floor(tailStep);
        if (points.length < 2 || toMs(tail) - toMs(tap.tick) <= SLIDE_WINDOW_MS || !fitsRange(head.tick, tail)) continue;
        const draft: Draft = { replaced: track.slice(start, index + 1), fromAlternatingTaps: true,
          note: { ...head, type: 'hold', length_tick: tail - head.tick, slide_points: [...points] } };
        if (!releaseWindowIsClear(notes, draft, glitch, beat)) continue;
        const existing = tapDrafts.get(head.tick) ?? [];
        if (!existing.some(candidate => sameShape(candidate, draft, 0))) existing.push(draft);
        tapDrafts.set(head.tick, existing);
      }
    }
  }
  const acceptTapDrafts = (proposals: readonly Draft[], byTick: ReadonlyMap<number, Draft[]>) => {
    for (const draft of proposals) {
      if (stats.slides >= songLimit || (draft.absorbedTaps && stats.absorption_slides.length >= ABSORPTION_SONG_LIMIT)) break;
      const tick = draft.note.tick;
      // A repeated tap phrase only changes if every copy admits the same or mirrored path.
      if (repeats.some(span => inSpan(tick, span.start, span.end))) continue;
      const required = repeats.filter(span => inSpan(tick, span.source, sourceEnd(span)));
      const copies = required.flatMap(span => {
        if (noteEndTick(draft.note) > sourceEnd(span)) return [];
        const targets = byTick.get(tick + span.start - span.source) ?? [];
        for (const target of targets) {
          const flip = Number(draft.note.lane) ^ Number(target.note.lane);
          if ((flip === 0 || flip === 3) && ((span.similarity ?? 0) < CLOSE_REPEAT_SIMILARITY || flip === 0) &&
              noteEndTick(target.note) <= span.end && sameShape(draft, target, flip)) return [{ draft: target, flip }];
        }
        return [];
      });
      if (copies.length === required.length) accept([{ draft, flip: 0 }, ...copies]);
    }
  };
  acceptTapDrafts([...tapDrafts.values()].flat()
    .sort((a, b) => b.replaced.length - a.replaced.length || a.note.tick - b.note.tick), tapDrafts);
  if (glitch && stats.slides < songLimit) {
    const grid = new GridMap(chart.timing.grid_map, beat);
    const repeatBoundaries = [...new Set(repeats.flatMap(span => [span.source, sourceEnd(span), span.start, span.end]))];
    const absorption = absorptionDrafts(tracks, map, grid,
      note => onsetTaps.get(note.tick) === note && !used.has(note.id) ? tapEvidence(note) : undefined,
      sectionKey, draft => {
        const start = draft.note.tick, tail = noteEndTick(draft.note);
        return fitsRange(start, tail) && !repeatBoundaries.some(tick => start < tick && tick < tail) &&
          releaseWindowIsClear(notes, draft, glitch, beat);
      });
    absorption.sort((a, b) => b.score - a.score || a.note.tick - b.note.tick);
    const byTick = new Map<number, Draft[]>();
    const unique: Draft[] = [];
    for (const draft of absorption) {
      const sameHead = byTick.get(draft.note.tick) ?? [];
      if (sameHead.some(prior => sameShape(prior, draft, 0) && prior.replaced.length === draft.replaced.length &&
          prior.replaced.every((note, i) => note === draft.replaced[i]))) continue;
      sameHead.push(draft);
      byTick.set(draft.note.tick, sameHead);
      unique.push(draft);
    }
    acceptTapDrafts(unique, byTick);
  }
  return { notes, stats, omitted };
}
