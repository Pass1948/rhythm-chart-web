import { ticksPerBar } from '../core/schema.ts';
import type { BpmMap } from '../core/timing.ts';
import { pyRound } from '../core/util.ts';
import { median } from '../analysis/dsp.ts';
import type { Candidate } from '../analysis/types.ts';
import type { SnappedCandidate } from './types.ts';
import { barStartAt, claimFillRuns, findFillRuns, type ThumbRules } from './rules.ts';
import { compareCandidatePriority, ONSET_STRENGTH, ONSET_WINDOW_MS, TIME_EPSILON_MS } from './evidence.ts';

type BarBudget = { ranked: SnappedCandidate[]; budget: number };

function snapToTempoGrid(map: BpmMap, localMs: number, localTick: number, step: number): number {
  const index = map.indexByTick(localTick);
  const anchor = map.entries[index]!.tick;
  const rounded = anchor + pyRound((localTick - anchor) / step) * step;
  const next = map.entries[index + 1]?.tick;
  if (next === undefined) return rounded;

  // A short final cell ends at the next tempo row, which starts a fresh grid.
  const last = anchor + (Math.ceil((next - anchor) / step) - 1) * step;
  const inSegment = Math.min(rounded, last);
  return Math.abs(map.tickToMs(next) - localMs) < Math.abs(map.tickToMs(inSegment) - localMs) ? next : inSegment;
}

/** Keep the strong beats already selected by the budget, then spend the remaining slots on whole fills. */
export function selectFillBundles(bars: ReadonlyMap<number, BarBudget>, map: BpmMap, offset: number,
  rules: ThumbRules): Set<number> {
  if (!rules.fill) return new Set();
  const candidates = [...bars.values()].flatMap(({ ranked }) => ranked).sort((a,b) => a.tick - b.tick);
  const strength = (run: SnappedCandidate[]) => run.reduce((sum, c) => sum + c.strength, 0) / run.length;
  const runs = findFillRuns(candidates, map, offset, rules)
    .sort((a,b) => strength(b) - strength(a) || a[0]!.tick - b[0]!.tick);
  const strong = new Set<number>();
  const capacity = new Map<number, number>();
  for (const [bar, { ranked, budget }] of bars) {
    const beats = ranked.slice(0, budget).filter(c => (c.tick - map.entryAt(c.tick).tick) % map.resolution === 0);
    for (const c of beats) strong.add(c.tick);
    capacity.set(bar, budget - beats.length);
  }
  const approved = claimFillRuns(runs, map, rules.fill, run => {
    const costs = new Map<number, number>();
    for (const c of run) {
      if (strong.has(c.tick)) continue;
      const bar = barStartAt(map, c.tick);
      costs.set(bar, (costs.get(bar) ?? 0) + 1);
    }
    if ([...costs].some(([bar, cost]) => cost > capacity.get(bar)!)) return false;
    for (const [bar, cost] of costs) capacity.set(bar, capacity.get(bar)! - cost);
    return true;
  });
  return new Set(approved.flatMap(run => run.map(c => c.tick)));
}

/** 후보를 격자에 붙인다. 허용 오차를 넘으면 버린다. 같은 격자 칸에 여럿이면 가장 센 것만 남긴다. 반환: [칸 tick → 후보, 버린 개수] */
export function snapCandidates(
  cands: Candidate[],
  bpmMap: BpmMap,
  offsetMs: number,
  durationMs: number,
  step: number,
  toleranceMs: number,
  report?: (stage: 'grid' | 'merged' | 'outside_range' | 'onset_support', tick: number) => void,
  requireOnsetSupport = false,
): [Map<number, SnappedCandidate>, number] {
  const kept = new Map<number, SnappedCandidate>();
  let dropped = 0;
  for (const c of cands) {
    const localMs = c.time_ms - offsetMs;
    const localTick = bpmMap.msToTick(localMs);
    const tick = requireOnsetSupport ? snapToTempoGrid(bpmMap, localMs, localTick, step) : pyRound(localTick / step) * step;
    if (tick < 0) {
      dropped += 1;
      report?.('outside_range', tick);
      continue;
    }
    const err = Math.abs(bpmMap.tickToMs(tick) - localMs);
    const finalMs = bpmMap.tickToMs(tick) + offsetMs;
    if (err > toleranceMs || (durationMs && finalMs > durationMs - 30)) {
      dropped += 1;
      report?.(err > toleranceMs ? 'grid' : 'outside_range',
        err > toleranceMs ? bpmMap.msToTickInt(localMs) : tick);
      continue;
    }
    if (requireOnsetSupport && (c.strength < ONSET_STRENGTH || err > ONSET_WINDOW_MS + TIME_EPSILON_MS)) {
      report?.('onset_support', tick);
      continue;
    }
    const prev = kept.get(tick);
    if (prev) report?.('merged', tick);
    if (!prev || c.strength > prev.strength) kept.set(tick, { ...c, tick, err_ms: err });
  }
  return [kept, dropped];
}

/** 마디마다 노트 예산을 두고 센 후보부터 고른다. 마디의 소리 세기에 따라 예산을 늘리고 줄이되 최댓값을 제한한다. */
export function selectByBarBudget(
  snapped: Map<number, SnappedCandidate>,
  bpmMap: BpmMap,
  npsBase: number,
  maxNps: number,
  minGapMs: number,
  ramp: ((pos: number) => number) | null = null,
  relative = false,
  patterns?: { rules: ThumbRules; offset: number; onFillSelection?: (ticks: ReadonlySet<number>) => void;
    sectionWeightAtMs?: (audioMs: number) => number },
): [SnappedCandidate[], { budget: number; gap: number }] {
  const bars = new Map<number, SnappedCandidate[]>();
  for (const [tick, c] of snapped) {
    const b = barStartAt(bpmMap, tick);
    const list = bars.get(b);
    if (list) list.push(c);
    else bars.set(b, [c]);
  }
  if (!bars.size) return [[], { budget: 0, gap: 0 }];
  const sums = new Map<number, number>();
  for (const [b, lst] of bars) sums.set(b, lst.reduce((s, c) => s + c.strength, 0));
  const medianSum = median([...sums.values()]) || 1.0;
  const chosen: SnappedCandidate[] = [];
  const budgets = new Map<number, BarBudget>();
  let droppedBudget = 0;
  const barKeys = [...bars.keys()];
  const lastBar = Math.max(...barKeys);
  const firstBar = Math.min(...barKeys);
  for (const b of [...barKeys].sort((x, y) => x - y)) {
    const index = bpmMap.indexByTick(b);
    const meter = bpmMap.entries[index]!;
    const end = Math.min(b + ticksPerBar(meter.beats_per_bar,meter.beat_unit), bpmMap.entries[index+1]?.tick ?? Infinity);
    const barSec = (bpmMap.tickToMs(end) - bpmMap.tickToMs(b)) / 1000;
    let rel = Math.min(1.6, Math.max(0.4, sums.get(b)! / medianSum));
    if (patterns?.sectionWeightAtMs) {
      const center = (bpmMap.tickToMs(b) + bpmMap.tickToMs(end)) / 2 + patterns.offset;
      rel *= patterns.sectionWeightAtMs(center);
    }
    if (ramp !== null) {
      // 레퍼런스 모드: 곡 위치에 따른 가중 (도입부 낮게, 후반 높게)
      rel *= ramp(relative ? (b - firstBar) / Math.max(lastBar - firstBar, 1) : b / Math.max(lastBar, 1));
    }
    const budget = Math.trunc(Math.min(maxNps * barSec, Math.max(1, pyRound(npsBase * barSec * rel))));
    const ranked = [...bars.get(b)!].sort(compareCandidatePriority);
    budgets.set(b, { ranked, budget });
  }
  const bundleTicks = patterns ? selectFillBundles(budgets, bpmMap, patterns.offset, patterns.rules) : new Set<number>();
  patterns?.onFillSelection?.(bundleTicks);
  for (const [bar, { ranked, budget }] of budgets) {
    const baseline = ranked.slice(0, budget);
    const bundled = ranked.filter(c => bundleTicks.has(c.tick));
    const take = bundled.length ? [...new Set([
      ...bundled, ...baseline.filter(c => (c.tick - bpmMap.entryAt(bar).tick) % bpmMap.resolution === 0), ...ranked,
    ])].slice(0, budget) : baseline;
    droppedBudget += ranked.length - take.length;
    chosen.push(...take);
  }
  chosen.sort((x, y) => x.tick - y.tick);
  // 최소 간격 (마디 경계를 넘는 이웃까지 확인): 약한 쪽을 버린다
  const out: SnappedCandidate[] = [];
  let droppedGap = 0;
  for (const c of chosen) {
    const t = bpmMap.tickToMs(c.tick);
    if (out.length && t - bpmMap.tickToMs(out[out.length - 1]!.tick) < minGapMs) {
      droppedGap += 1;
      if (c.strength > out[out.length - 1]!.strength) out[out.length - 1] = c;
      continue;
    }
    out.push(c);
  }
  return [out, { budget: droppedBudget, gap: droppedGap }];
}
