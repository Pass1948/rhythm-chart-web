import type { ChartNote } from '../core/schema.ts';
import { primaryRole } from '../analysis/candidateEvidence.ts';
import type { Candidate } from '../analysis/types.ts';
import type { BpmMap } from '../core/timing.ts';
import presets from '../../config/presets.json';
import { thumbIssues, type ThumbRules } from './rules.ts';

/** Identify a four-lane permutation up to rotation, preserving its direction. */
export function fourLaneCycle(lanes: readonly number[]): string | undefined {
  if (lanes.length !== 4 || new Set(lanes).size !== 4) return undefined;
  const start = lanes.indexOf(0);
  return [...lanes.slice(start), ...lanes.slice(0, start)].join('');
}

export function isRepeatedSound(first: Candidate | undefined, next: Candidate | undefined): boolean {
  return !!first?.roles && !!next?.roles && primaryRole(first.roles) === primaryRole(next.roles) &&
    first.band === next.band && Math.abs(first.strength - next.strength) <= 0.15;
}

export const GLIITCH_REPEAT_BEATS = 0.25;

export function repeatedTapIssues(
  sorted: readonly ChartNote[], source: ReadonlyMap<number, Candidate>, resolution: number,
): { code: string; note_ids: number[] }[] {
  const issues: { code: string; note_ids: number[] }[] = [];
  let run = 0;
  let previousTap: ChartNote | undefined;
  const minimum = resolution * GLIITCH_REPEAT_BEATS;
  for (const [index, note] of sorted.entries()) {
    if (note.type !== 'tap' || typeof note.lane !== 'number' ||
        sorted[index - 1]?.tick === note.tick || sorted[index + 1]?.tick === note.tick) {
      previousTap = undefined;
      run = 0;
      continue;
    }
    if (previousTap?.lane === note.lane) {
      if (note.tick - previousTap.tick < minimum ||
          !isRepeatedSound(source.get(previousTap.tick), source.get(note.tick))) {
        issues.push({ code: 'unsupported_repeat_tap', note_ids: [previousTap.id, note.id] });
      }
      if (++run >= 4) issues.push({ code: 'repeat_tap_limit', note_ids: sorted.slice(index - 3, index + 1).map(n => n.id) });
    } else {
      run = 1;
    }
    previousTap = note;
  }
  return issues;
}

/** Find equally spaced ABAB trills of single taps. Input is sorted by tick. */
export function tapTrills(notes: readonly ChartNote[], resolution: number, minHeads: number): ChartNote[][] {
  const trills: ChartNote[][] = [];
  let run: ChartNote[] = [];
  for (const [i, note] of notes.entries()) {
    const last = run.at(-1);
    const prior = run.at(-2);
    const gap = note.tick - (last?.tick ?? -Infinity);
    const singleTap = note.type === 'tap' && typeof note.lane === 'number' &&
      notes[i - 1]?.tick !== note.tick && notes[i + 1]?.tick !== note.tick;
    const alternates = singleTap && last && last.lane !== note.lane && gap <= resolution / 2;
    if (alternates && (!prior || (prior.lane === note.lane && last.tick - prior.tick === gap))) {
      run.push(note);
    } else {
      if (run.length >= minHeads) trills.push(run);
      run = alternates ? [last, note] : singleTap ? [note] : [];
    }
  }
  if (run.length >= minHeads) trills.push(run);
  return trills;
}

/** Rules that depend on sound evidence and therefore apply to generated notes only. */
export function musicalPatternIssues(
  notes: readonly ChartNote[], source: ReadonlyMap<number, Candidate>, resolution: number, difficulty: string,
): { code: string; note_ids: number[] }[] {
  const sorted = [...notes].sort((a, b) => a.tick - b.tick || a.id - b.id);
  const issues: { code: string; note_ids: number[] }[] = [];
  const previousLane = new Map<number, ChartNote>();
  const roleAt = (tick: number) => {
    const roles = source.get(tick)?.roles;
    return roles && primaryRole(roles);
  };
  const singleTaps = sorted.filter((note, i) => note.type === 'tap' && typeof note.lane === 'number' &&
    sorted[i - 1]?.tick !== note.tick && sorted[i + 1]?.tick !== note.tick);
  for (const [i, note] of singleTaps.entries()) {
    const lane = Number(note.lane);
    const role = roleAt(note.tick);
    const sameLane = previousLane.get(lane);
    const previousRole = sameLane && roleAt(sameLane.tick);
    if (sameLane && note.tick - sameLane.tick < resolution && role && previousRole && role !== previousRole) {
      issues.push({ code: 'mixed_jack', note_ids: [sameLane.id, note.id] });
    }
    previousLane.set(lane, note);
    const a = singleTaps[i - 2];
    const b = singleTaps[i - 1];
    if (a && b && note.tick - b.tick === resolution / 4 && b.tick - a.tick === resolution / 4) {
      const direction = lane - Number(b.lane);
      const firstRole = roleAt(a.tick);
      const secondRole = roleAt(b.tick);
      if (Math.abs(direction) === 1 && Number(b.lane) - Number(a.lane) === direction &&
          firstRole && secondRole && role && (firstRole !== secondRole || secondRole !== role)) {
        issues.push({ code: 'mixed_staircase', note_ids: [a.id, b.id, note.id] });
      }
    }
  }
  if (difficulty === 'HARD' || difficulty === 'GLIITCH') {
    for (const trill of tapTrills(sorted, resolution, 4)) {
      const noteIds = trill.map(note => note.id);
      const roles = trill.map(note => roleAt(note.tick));
      if (difficulty === 'HARD' && trill.length > 9) issues.push({ code: 'trill_limit', note_ids: noteIds });
      if (roles.some((role, i) => i >= 2 && role && roles[i - 2] && role !== roles[i - 2])) {
        issues.push({ code: 'mixed_trill', note_ids: noteIds });
      }
    }
  }
  if (difficulty === 'GLIITCH') {
    const mixedJacks = new Set(issues.filter(issue => issue.code === 'mixed_jack').map(issue => issue.note_ids.join(':')));
    issues.push(...repeatedTapIssues(sorted, source, resolution)
      .filter(issue => issue.code !== 'unsupported_repeat_tap' || !mixedJacks.has(issue.note_ids.join(':'))));
  }
  return issues;
}

export function repeatsPattern(previous: readonly ChartNote[], added: readonly ChartNote[]): boolean {
  const { min_notes, max_notes, repetitions } = presets.generation.pattern_repeat;
  const history = [...previous.slice(-max_notes * repetitions)];
  return added.some(note => {
    history.push(note);
    for (let size = min_notes; size <= max_notes; size++) {
      const start = history.length - size * repetitions;
      if (start < 0) continue;
      const run = history.slice(start);
      if (run.some((n, i) => n.type !== 'tap' || n.tick === run[i - 1]?.tick)) continue;
      const motif = run.slice(0, size);
      if (run.every((n, i) => {
        const j = i % size;
        return n.lane === motif[j]!.lane &&
          n.tick - run[i - j]!.tick === motif[j]!.tick - motif[0]!.tick;
      })) return true;
    }
    return false;
  });
}

/** Try the other hand first, then vary the lanes while retaining the selected onset group. */
export function placeFillPattern(ticks: readonly number[], prefix: ChartNote[], id: number,
  map: BpmMap, offset: number, rules: ThumbRules, checkPrefix: readonly ChartNote[] = prefix,
  accept?: (notes: readonly ChartNote[]) => boolean,
): ChartNote[] | undefined {
  const last = prefix.at(-1);
  const startHands = last && Number(last.lane) < 2 ? [2, 0] : [0, 2];
  let repeated: ChartNote[] | undefined;
  for (const hand of startHands) {
    const other = 2 - hand;
    const patterns = [[hand, other, hand + 1, other + 1], [hand + 1, other, hand, other + 1],
      [hand, other + 1, hand + 1, other], [hand + 1, other + 1, hand, other]];
    if ((rules.fill?.maxSameHandRun ?? 1) > 1) {
      patterns.push([hand, hand + 1, other, other + 1], [hand, other], [hand + 1, other + 1]);
    }
    for (const lanes of patterns) {
      const proposed = ticks.map((tick, i): ChartNote => ({ id: id + i, tick, lane: lanes[i % lanes.length]!, type: 'tap' }));
      const arrangement = [...checkPrefix, ...proposed];
      if (thumbIssues(arrangement, map, offset, rules).length || (accept && !accept(arrangement))) continue;
      if (!repeatsPattern(prefix, proposed)) return proposed;
      repeated ??= proposed;
    }
  }
  return repeated;
}
