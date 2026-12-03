import type { ChartNote } from '../core/schema.ts';
import type { BpmMap } from '../core/timing.ts';
import presets from '../../config/presets.json';
import { thumbIssues, type ThumbRules } from './rules.ts';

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
  map: BpmMap, offset: number, rules: ThumbRules, checkPrefix: readonly ChartNote[] = prefix): ChartNote[] | undefined {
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
      if (thumbIssues([...checkPrefix, ...proposed], map, offset, rules).length) continue;
      if (!repeatsPattern(prefix, proposed)) return proposed;
      repeated ??= proposed;
    }
  }
  return repeated;
}
