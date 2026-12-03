import type { ChartNote } from '../core/schema.ts';
import { ticksPerBar } from '../core/schema.ts';
import type { BpmMap } from '../core/timing.ts';
import type { TimedSlidePoint } from '../core/slidePoints.ts';
import { pyRound } from '../core/util.ts';
import presets from '../../config/presets.json';

export type FillRules = {
  minNotes: number; maxNotes: number; restBeats: number; perBar?: number; maxSameHandRun: number;
  globalGap: number; handGap: number; laneGap?: number; window?: number;
};
export type ThumbRules = typeof presets.thumb_rules.EASY & { eighthAlternateGap?: number; fill?: FillRules };

export function generationDifficultyKey(name: string) {
  return name.toUpperCase().replace(/^GLITCH$/, 'GLIITCH');
}

export function thumbRules(name: string): ThumbRules {
  const table = presets.thumb_rules;
  const key = generationDifficultyKey(name);
  const { eighthAlternateGap: _, ...fallback } = table.NORMAL;
  return table[key as keyof typeof table] ?? fallback;
}

export function barStartAt(map: BpmMap, tick: number): number {
  const entry = map.entryAt(tick);
  const width = ticksPerBar(entry.beats_per_bar, entry.beat_unit);
  return entry.tick + Math.floor((tick - entry.tick) / width) * width;
}

type FillInput = { tick: number; tap?: boolean; endTick?: number; hand?: number };

/** Inputs are in time order, one per onset. Missing hands represent unassigned candidates. */
export function findFillRuns<T extends FillInput>(inputs: readonly T[], map: BpmMap, offset: number,
  rules: ThumbRules): T[][] {
  const fill = rules.fill;
  if (!fill) return [];
  const step = map.resolution / 4;
  const rest = map.resolution * fill.restBeats;
  const minGap = Math.min(rules.globalGap, fill.globalGap);
  const minHandGap = Math.min(rules.handGap, fill.handGap);
  const time = (n: T) => pyRound(map.tickToMs(n.tick) + offset);
  const runs: T[][] = [];
  let previousEnd = -Infinity;
  for (let start = 0; start < inputs.length;) {
    const first = inputs[start]!;
    let end = start + 1;
    while (first.tap !== false && end < inputs.length && inputs[end]!.tap !== false &&
           inputs[end]!.tick - inputs[end - 1]!.tick === step) end++;
    const last = inputs[end - 1]!;
    if (end - start >= fill.minNotes && end - start <= fill.maxNotes &&
        first.tick - previousEnd >= rest && (inputs[end]?.tick ?? Infinity) - last.tick >= rest) {
      const run = inputs.slice(start, end);
      let lastHand: number | undefined;
      let sameHand = 0;
      if (run.every((n, i) => {
        sameHand = n.hand !== undefined && n.hand === lastHand ? sameHand + 1 : 1;
        lastHand = n.hand;
        return n.tap !== false && sameHand <= fill.maxSameHandRun &&
          (i === 0 || time(n) - time(run[i - 1]!) >= minGap) &&
          (fill.maxSameHandRun !== 1 || i < 2 || time(n) - time(run[i - 2]!) >= minHandGap);
      })) runs.push(run);
    }
    for (let i = start; i < end; i++) {
      const n = inputs[i]!;
      previousEnd = Math.max(previousEnd, n.tick, n.endTick ?? n.tick);
    }
    start = end;
  }
  return runs;
}

/** Admission accounts for each bar crossed by a fill. */
export function claimFillRuns<T extends FillInput>(
  runs: readonly T[][], map: BpmMap, fill: FillRules, canTake: (run: readonly T[]) => boolean = () => true,
): T[][] {
  const counts = new Map<number, number>();
  return runs.filter(run => {
    const bars = new Set(run.map(n => barStartAt(map, n.tick)));
    if ([...bars].some(bar => (counts.get(bar) ?? 0) >= (fill.perBar ?? Infinity)) || !canTake(run)) return false;
    for (const bar of bars) counts.set(bar, (counts.get(bar) ?? 0) + 1);
    return true;
  });
}

export function isEighthAlternateInterval(firstTick: number, nextTick: number, gap: number, map: BpmMap, r: ThumbRules) {
  return r.eighthAlternateGap !== undefined && nextTick - firstTick === map.resolution / 2 &&
    gap >= r.eighthAlternateGap && gap < r.globalGap;
}

export function thumbIssues(
  notes: ChartNote[], map: BpmMap, offset: number, r: ReturnType<typeof thumbRules>,
  slides?: ReadonlyMap<ChartNote, readonly TimedSlidePoint[]>,
) {
  const hasSlides = Boolean(slides?.size);
  const single = notes.filter(n => typeof n.lane === 'number');
  const timed = single.flatMap(n => {
    const points = slides?.get(n) ?? [];
    const end = pyRound(map.tickToMs(n.tick + (n.length_tick || 0)) + offset);
    const inputs = [
      { lane: Number(n.lane), ms: pyRound(map.tickToMs(n.tick) + offset) },
      ...points.map(({ lane, timeMs }) => ({ lane, ms: timeMs })),
    ];
    // 경유점은 도착 레인의 새 입력이다. 이전 레인의 명목상 유지는 같은 시각에 끝난다.
    return inputs.map((input, i) => ({
      ...n,
      lane: input.lane, hand: input.lane < 2 ? 0 : 1, ms: input.ms,
      end: inputs[i + 1]?.ms ?? end, noteEnd: end, isHead: i === 0,
    }));
  }).sort((a,b) => (hasSlides ? a.ms-b.ms : a.tick-b.tick) || a.id-b.id);
  type N = typeof timed[number];
  const issues: {code:string, level:string, message:string, note_ids:number[]}[] = [];
  function add(code:string, message:string, group:N[], level='warning') {
    issues.push({code, level, message, note_ids:group.map(n => n.id)});
  }
  const groups = new Map<number,N[]>();
  for (const n of timed) {
    const time = hasSlides ? n.ms : n.tick;
    if (!groups.has(time)) groups.set(time, []);
    groups.get(time)!.push(n);
  }
  const fillOf = new Map<N, number>();
  if (r.fill) {
    const inputs = [...groups.values()].map(group => {
      const n = group[0]!;
      return { tick: n.isHead ? n.tick : map.msToTick(n.ms - offset),
        tap: group.length === 1 && n.type === 'tap', hand: n.hand, n,
        endTick: Math.max(...group.map(x => x.tick + (x.length_tick ?? 0))) };
    });
    const runs = findFillRuns(inputs, map, offset, r);
    if (r.fill.perBar !== undefined) {
      // A tap run legal at the base gaps must not take a bar's exception from a faster fill.
      const needsGapException = (run: typeof inputs) => {
        const lastHandMs = [-Infinity, -Infinity];
        return run.some(({ n }, i) => {
          const handGap = n.ms - lastHandMs[n.hand]!;
          const globalGap = n.ms - (run[i - 1]?.n.ms ?? -Infinity);
          lastHandMs[n.hand] = n.ms;
          return handGap < r.handGap || globalGap < r.globalGap;
        });
      };
      runs.sort((a, b) => Number(needsGapException(b)) - Number(needsGapException(a)));
    }
    claimFillRuns(runs, map, r.fill).forEach((run, index) => {
      for (const { n } of run) fillOf.set(n, index);
    });
  }
  const sameFill = (a: N, b: N) => fillOf.has(a) && fillOf.get(a) === fillOf.get(b);
  const history:N[] = [];
  const lastLane = new Map<number,N>();
  const lastHand = new Map<number,N>();
  const lastHold = new Map<number,N>();
  let active:N[] = [], prev:N[] = [], chords:N[] = [], holds:N[] = [], run=1;
  for (const group of groups.values()) {
    const first = group[0]!, ms = first.ms;
    active = active.filter(n => n.end > ms);
    const playing = [...active,...group];
    if (playing.length > 2) add(active.length ? 'too_many_held':'too_many_at_once','동시에 누르는 노트가 세 개 이상입니다.',playing,'error');
    if (group.length > 1) chords.push(first);
    if (prev.length) {
      const gap = ms-prev[0]!.ms, pair=[prev[0]!,first];
      const prior = prev[0]!;
      const eighth = prev.length === 1 && group.length === 1 && prior.type === 'tap' && first.type === 'tap' &&
        prior.hand !== first.hand && !active.length && isEighthAlternateInterval(prior.tick, first.tick, gap, map, r);
      const globalGap = sameFill(prior, first) ? Math.min(r.globalGap, r.fill!.globalGap) : r.globalGap;
      if (gap < globalGap && !eighth) add('R3','전체 입력 간격이 짧습니다.',pair);
      if (r.run && run >= r.run && gap < 300) add('R4','빠른 구간 뒤 쉼이 짧습니다.',pair);
      run = gap <= 150 ? run+1 : 1;
      if ((group.length>1 || prev.length>1) && gap<r.chordGap) add('R6','동시 입력 앞뒤 간격이 짧습니다.',pair);
    }
    while (history.length && history[0]!.ms <= ms-1000) history.shift();
    for (const n of group) {
      const hand=lastHand.get(n.hand), lane=lastLane.get(Number(n.lane)), hold=lastHold.get(n.hand);
      if (hand && hand.ms===ms) add('same_hand_at_once','한 손에 두 입력이 겹칩니다.',[hand,n],'error');
      else if (hand && ms-hand.ms < (sameFill(hand,n) ? Math.min(r.handGap, r.fill!.handGap) : r.handGap)) add('R1','같은 손 입력 간격이 짧습니다.',[hand,n]);
      if (lane && ms-lane.ms < (sameFill(lane,n) ? Math.min(r.laneGap, r.fill!.laneGap ?? r.laneGap) : r.laneGap)) add('R2','같은 레인 입력 간격이 짧습니다.',[lane,n]);
      if (hold && (n.isHead || hold.id !== n.id) && ms>=hold.end && ms-hold.end<r.release) add('L3','롱노트를 뗀 뒤 여유가 부족합니다.',[hold,n]);
      for (const h of active) {
        if (h.hand===n.hand) add('held_hand','롱노트를 누르는 손에 입력이 겹칩니다.',[h,n],'error');
        else if (!r.inner || (hand && hand.ms>=h.ms && ms-hand.ms<r.inner)) add('L4','롱노트 중 반대 손 입력 제한을 넘었습니다.',[hand && hand.ms>=h.ms ? hand:h,n]);
      }
      if (!r.inner && group.length>1 && group.some(x=>x.type==='hold') && n===first) add('L4','롱노트 시작에 반대 손 입력이 있습니다.',group);
      if (n.type==='hold') {
        if (n.isHead) {
          const min = Math.max(r.holdMs, 60000/map.entryAt(n.tick).bpm*r.beats);
          if (n.noteEnd-ms<min) add('L1','롱노트 길이가 짧습니다.',[n]);
          if (n.noteEnd-ms>r.maxHold) add('L2','롱노트 길이가 깁니다.',[n]);
          holds.push(n);
        }
        lastHold.set(n.hand,n);
      }
      history.push(n);
      const recent = history.filter(x=>x.ms>ms-300);
      const window = r.fill?.window !== undefined && recent.every(x => sameFill(x,n)) ? Math.max(r.window, r.fill.window) : r.window;
      if (recent.length>window) add('R5','300ms 안에 입력이 많습니다.',recent);
      const same = history.filter(x=>x.hand===n.hand);
      if (history.length>r.nps || same.length>r.handNps) add('R8','1초 안에 입력이 많습니다.',history.length>r.nps ? history.slice():same);
      lastHand.set(n.hand,n);
      lastLane.set(Number(n.lane),n);
    }
    active.push(...group.filter(n=>n.type==='hold'));
    prev=group;
  }
  if (100*chords.length>r.chord*groups.size) add('R7','동시 입력 비율을 넘었습니다.',chords);
  if (100*holds.length>r.hold*single.length) add('L5','롱노트 비율을 넘었습니다.',holds);
  return issues;
}
