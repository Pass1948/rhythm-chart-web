import type { ChartNote } from '../core/schema.ts';
import { RESOLUTION, ticksPerBar } from '../core/schema.ts';
import type { BpmMap } from '../core/timing.ts';
import type { GenerationChangeReason, RepairAction, SnappedCandidate } from './types.ts';
import type { resolveOptions } from './generate.ts';
import { barStartAt, claimFillRuns, findFillRuns, isEighthAlternateInterval, thumbIssues } from './rules.ts';
import { musicalPatternIssues, placeFillPattern, repeatsPattern } from './patterns.ts';
import { pyRound } from '../core/util.ts';
import { candidateSustainMs } from '../analysis/candidateEvidence.ts';
import { compareCandidatePriority, notePromotions, type MusicalEvidence } from './evidence.ts';
import { reuseRepeatLanes } from './structure.ts';
import { shapeLaneFlow } from './laneFlow.ts';

function contextWindow(notes: readonly ChartNote[], map: BpmMap, firstTick: number, lastTick: number, radius: number,
  maxFillNotes: number) {
  const barEnd = (tick: number) => {
    const index = map.indexByTick(tick);
    const meter = map.entries[index]!;
    return Math.min(barStartAt(map, tick) + ticksPerBar(meter.beats_per_bar, meter.beat_unit),
      map.entries[index + 1]?.tick ?? Infinity);
  };
  const start = Math.min(map.msToTick(map.tickToMs(firstTick) - radius),
    barStartAt(map, barStartAt(map, firstTick) - 1));
  const end = Math.max(map.msToTick(map.tickToMs(lastTick) + radius), barEnd(barEnd(lastTick)));
  let low = 0, high = notes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (notes[mid]!.tick < start) low = mid + 1;
    else high = mid;
  }
  let from = low, to = low;
  while (to < notes.length && notes[to]!.tick <= end) to++;
  if (from === to) return [];
  // Keep a fill that crosses either edge intact, even when the time radius cuts it in two.
  const step = map.resolution / 4;
  for (let i = 0; i < maxFillNotes && from > 0 && notes[from]!.tick - notes[from - 1]!.tick === step; i++) from--;
  for (let i = 0; i < maxFillNotes && to < notes.length && notes[to]!.tick - notes[to - 1]!.tick === step; i++) to++;
  return notes.slice(from, to);
}

function rankWithEighthGroups(ranked: SnappedCandidate[], chronological: SnappedCandidate[],
  alternate: (a: number, b: number) => boolean): SnappedCandidate[] {
  const groups = new Map<number, SnappedCandidate[]>();
  for (let i = 1; i < chronological.length; i++) {
    const previous = chronological[i - 1]!;
    const current = chronological[i]!;
    if (!alternate(previous.tick, current.tick)) continue;
    const group = groups.get(previous.tick) ?? [previous];
    group.push(current);
    groups.set(previous.tick, group);
    groups.set(current.tick, group);
  }
  const placed = new Set<SnappedCandidate[]>();
  return ranked.flatMap(candidate => {
    const group = groups.get(candidate.tick);
    if (!group) return [candidate];
    if (placed.has(group)) return [];
    placed.add(group);
    return group;
  });
}

export function assignNotes(candidates:SnappedCandidate[], map:BpmMap, offset:number, end:number,
  opt:ReturnType<typeof resolveOptions>, report?: (reason: GenerationChangeReason) => void,
  selectedFillTicks?: ReadonlySet<number>, evidence?: MusicalEvidence,
  structure?: { weightAtTick?: (tick: number) => number; repeats: Parameters<typeof reuseRepeatLanes>[1] }) {
  const notes:ChartNote[]=[], changes:{tick:number,action:string}[]=[];
  const uses=[0,0,0,0];
  const r=opt.rules;
  const source = new Map(candidates.map(c => [c.tick, c]));
  const weightAtTick = structure?.weightAtTick;
  const weights = weightAtTick ? new Map(candidates.map(c => [c.tick, weightAtTick(c.tick)])) : undefined;
  const musicIssues = (list: readonly ChartNote[]) => musicalPatternIssues(list, source, map.resolution, opt.difficulty);
  const placementIssues = (list: ChartNote[], rules = r) => {
    const thumb = thumbIssues(list, map, offset, rules);
    return evidence ? [...thumb, ...musicIssues(list)] : thumb;
  };
  const fillCheck = evidence ? (list: readonly ChartNote[]) => musicIssues(list).length === 0 : undefined;
  const ranks=[...candidates].sort((a,b)=> {
    const beat=(t:number)=>Number((t-map.entryAt(t).tick)%RESOLUTION===0);
    return beat(b.tick)-beat(a.tick) || compareCandidatePriority(a, b);
  });
  const chronological = [...candidates].sort((a,b) => a.tick - b.tick);
  const eligibleFills = findFillRuns(chronological, map, offset, r);
  if (selectedFillTicks?.size) {
    const selected = (run: SnappedCandidate[]) => run.every(n => selectedFillTicks.has(n.tick));
    eligibleFills.sort((a, b) => Number(selected(b)) - Number(selected(a)));
  }
  const fillRuns = r.fill ? claimFillRuns(eligibleFills, map, r.fill) : [];
  const byFillStart = new Map(fillRuns.map(run => [run[0]!.tick, run]));
  const time = (tick: number) => pyRound(map.tickToMs(tick) + offset);
  const alternate = (a: number, b: number) => isEighthAlternateInterval(a, b, time(b) - time(a), map, r);
  const patterned = fillRuns.length > 0;
  const order = patterned ? chronological : r.eighthAlternateGap !== undefined ?
    rankWithEighthGroups(ranks, chronological, alternate) : ranks;
  const tapsByTick = new Map<number, ChartNote>();
  const fillTicks = new Set<number>();
  const placedFills = new Map<number, SnappedCandidate[]>();
  const tapRadius = Math.max(3000,r.run*150+300,r.handGap,r.laneGap);
  const maxFillNotes = r.fill?.maxNotes ?? 0;
  let id=1;
  for (const c of order) {
    if (fillTicks.has(c.tick)) continue;
    const fill = byFillStart.get(c.tick);
    if (fill) {
      const prefix = contextWindow(notes, map, c.tick, fill.at(-1)!.tick, tapRadius, maxFillNotes);
      const assigned = placeFillPattern(fill.map(n => n.tick), notes, id, map, offset, r, prefix, fillCheck);
      if (assigned) {
        for (const n of assigned) {
          uses[Number(n.lane)]!++;
          fillTicks.add(n.tick);
          notes.push(n);
        }
        placedFills.set(c.tick, fill);
        id += assigned.length;
        continue;
      }
    }
    const prev = patterned ? notes.at(-1) : tapsByTick.get(c.tick - map.resolution / 2);
    const preferOtherHand = prev && (patterned || alternate(prev.tick, c.tick));
    const nearby=patterned ? contextWindow(notes, map, c.tick, c.tick, tapRadius, maxFillNotes) :
      notes.filter(n=>Math.abs(map.tickToMs(c.tick)-map.tickToMs(n.tick))<=tapRadius);
    const localHands = [0, 0];
    if (evidence) {
      const bar = barStartAt(map, c.tick);
      const firstBar = barStartAt(map, bar - 1);
      for (const note of nearby) {
        if (note.tick >= firstBar && barStartAt(map, note.tick) <= bar) localHands[Number(note.lane) < 2 ? 0 : 1]!++;
      }
    }
    const lanes=[0,1,2,3].sort((a,b)=>{
      const handCount=(l:number)=>l<2 ? uses[0]!+uses[1]! : uses[2]!+uses[3]!;
      const sameHand = (lane: number) => Number((lane < 2) === (Number(prev?.lane) < 2));
      const localCount = (lane: number) => localHands[lane < 2 ? 0 : 1]!;
      return (preferOtherHand ? sameHand(a)-sameHand(b) : 0) || localCount(a)-localCount(b) ||
        handCount(a)-handCount(b) || uses[a]!-uses[b]! || a-b;
    });
    const n:ChartNote={id,tick:c.tick,lane:0,type:'tap'};
    if (patterned) {
      lanes.sort((a,b) => Number(repeatsPattern(notes, [{ ...n, lane: a }])) -
        Number(repeatsPattern(notes, [{ ...n, lane: b }])));
    }
    const failedCodes: string[][] = [];
    if (!lanes.some(lane => {
      n.lane = lane;
      const issues = placementIssues([...nearby,n]);
      if (report && issues.length) {
        const related = issues.filter(issue => issue.note_ids.includes(n.id));
        failedCodes.push((related.length ? related : issues).map(issue => issue.code));
      }
      return issues.length === 0;
    })) {
      if (report) {
        const preferred = failedCodes[0]!;
        // 후보를 네 번 세지 않고, 모든 레인에 공통인 제약을 우선 기록한다.
        const code = preferred.find(code => failedCodes.every(codes => codes.includes(code))) ?? preferred[0]!;
        report({ change_index: changes.length, tick: c.tick, stage: 'rules', code });
      }
      changes.push({tick:c.tick,action:'제외'});
      continue;
    }
    uses[Number(n.lane)]!++;
    tapsByTick.set(n.tick, n);
    notes.push(n); id++;
  }
  notes.sort((a,b)=>a.tick-b.tick);
  const placedFillStarts = [...placedFills.keys()];
  // Chords are appended to notes, so keep a sorted onset index for local checks.
  const onsets = patterned ? notes.slice() : [];
  const chordsByTick = new Map<number, ChartNote>();
  const byTick=new Map(notes.map(n=>[n.tick,n]));
  const promotions = evidence ? notePromotions(candidates.filter(c => byTick.has(c.tick) && !fillTicks.has(c.tick)),
    map, offset, r, evidence, opt.ratios.hold > 0, opt.difficulty) : undefined;
  let chords=0;
  const localRules={...r,chord:100,hold:100};
  const radius=Math.max(1000,r.maxHold+r.release,300+150*r.run,r.globalGap,r.laneGap,r.handGap,r.chordGap,r.inner);
  const context = (n: ChartNote) => {
    if (!patterned) return notes.filter(x => Math.abs(map.tickToMs(x.tick)-map.tickToMs(n.tick)) <= radius);
    const local = contextWindow(onsets, map, n.tick, n.tick, radius, maxFillNotes);
    const taps = local.length;
    for (let i = 0; i < taps; i++) {
      const chord = chordsByTick.get(local[i]!.tick);
      if (chord) local.push(chord);
    }
    return local;
  };
  const chordOrder = weights ? [...ranks].sort((a, b) =>
    (b.priority ?? b.strength) * weights.get(b.tick)! - (a.priority ?? a.strength) * weights.get(a.tick)!) : ranks;
  for(const c of chordOrder) {
    if(chords+1>byTick.size*opt.chord/100) break;
    const n=byTick.get(c.tick);
    if(!n || fillTicks.has(n.tick)) continue;
    if (promotions && promotions.get(c.tick) !== 'chord') continue;
    const other={...n,id};
    const preferWide = evidence && opt.difficulty === 'GLIITCH';
    const lanes = Number(n.lane) < 2 ? (preferWide ? [3, 2] : [2, 3]) : [0, 1];
    const local=context(n);
    if (evidence && opt.difficulty !== 'GLIITCH' && local.some(otherNote =>
      otherNote.tick > n.tick && otherNote.tick - n.tick < map.resolution / 2)) continue;
    if(lanes.some(lane=>{other.lane=lane;return !thumbIssues([...local,other],map,offset,localRules).length;})) {
      chordsByTick.set(n.tick, other);
      notes.push(other);id++;chords++;
    }
  }
  notes.sort((a,b)=>a.tick-b.tick || a.id-b.id);
  let holds=0;
  const sustainPriority = (c: SnappedCandidate) => candidateSustainMs(c) * (weights?.get(c.tick) ?? 1);
  const holdOrder = [...notes].sort((a,b) => {
    const x = source.get(a.tick)!, y = source.get(b.tick)!;
    return sustainPriority(y) - sustainPriority(x) || y.strength-x.strength || a.tick-b.tick || a.id-b.id;
  });
  for(const n of holdOrder) {
    if(holds+1>notes.length*opt.ratios.hold/100) break;
    if(fillTicks.has(n.tick)) continue;
    if (promotions && promotions.get(n.tick) !== 'hold') continue;
    const ms=map.tickToMs(n.tick);
    const next=notes.find(x=>x.tick>n.tick && Number(x.lane)<2===(Number(n.lane)<2));
    const nextFill = placedFillStarts.find(tick => tick > n.tick);
    const fillRest = nextFill === undefined ? Infinity : map.tickToMs(nextFill - map.resolution * r.fill!.restBeats);
    const c = source.get(n.tick)!;
    const sustain = candidateSustainMs(c);
    const soundEnd = evidence ? Math.min(ms + sustain, c.time_ms - offset + sustain) : Infinity;
    const phraseEnd = evidence?.rests.find(rest => rest.end > n.tick);
    const restLimit = phraseEnd ? map.tickToMs(phraseEnd.start) : Infinity;
    const nextInput = evidence && (opt.difficulty === 'EASY' || opt.difficulty === 'NORMAL')
      ? notes.find(x => x.tick > n.tick)
      : undefined;
    const inputLimit = nextInput ? map.tickToMs(nextInput.tick) : Infinity;
    const limit=Math.min(end-offset,ms+r.maxHold,fillRest,soundEnd,restLimit,inputLimit,
      next ? map.tickToMs(next.tick)-r.release : Infinity);
    const step=RESOLUTION/(evidence ? 4 : 2);
    const max=Math.floor((map.msToTick(limit)-n.tick)/step)*step;
    const local=context(n);
    for(let length=max;length>0;length-=step) {
      n.type='hold'; n.length_tick=length;
      if(!thumbIssues(local,map,offset,localRules).length){holds++;changes.push({tick:n.tick,action:'롱노트'});break;}
      n.type='tap'; delete n.length_tick;
    }
  }
  // Every accepted repair strictly reduces the violation count or removes one note.
  const priority = new Map(ranks.map((c,index) => [c.tick,index]));
  const budget = notes.length * 4 + 1;
  for (let pass = 0; pass < budget; pass++) {
    const issues = placementIssues(notes);
    if (!issues.length) break;
    const ids = new Set(issues[0]!.note_ids);
    const affected = notes.filter(n => ids.has(n.id)).sort((a,b) =>
      priority.get(b.tick)! - priority.get(a.tick)! || b.id-a.id);
    const n = affected[0];
    if (!n) throw new Error('규칙 위반 위치를 찾지 못했습니다.');
    let action = '제외';
    let stage: RepairAction = 'removed';
    const original = n.lane;
    for (const lane of [0,1,2,3]) {
      n.lane = lane;
      if (placementIssues(notes).length < issues.length) {
        action = '레인 이동';
        stage = 'moved';
        break;
      }
    }
    if (action === '제외') {
      n.lane = original;
      if (n.type === 'hold') {
        n.type = 'tap';
        delete n.length_tick;
        action = '단타로 변경';
        stage = 'to_tap';
      } else notes.splice(notes.indexOf(n),1);
    }
    report?.({ change_index: changes.length, tick: n.tick, stage, code: issues[0]!.code, note_id: n.id });
    changes.push({tick:n.tick,action});
  }
  if (placementIssues(notes).length) throw new Error('생성 결과 규칙 검사 실패');
  if (evidence) {
    const originalLanes = notes.map(note => note.lane);
    shapeLaneFlow(notes, map, opt.difficulty, source, placedFills, (first, last) => {
      const local = contextWindow(notes, map, first, last, Math.max(tapRadius, radius), maxFillNotes);
      return placementIssues(local, localRules).length === 0;
    }, weights);
    if (placementIssues(notes).length) notes.forEach((note, i) => { note.lane = originalLanes[i]!; });
  }
  const repeatLanes = structure
    ? reuseRepeatLanes(notes, structure.repeats, opt.difficulty, proposed => !placementIssues(proposed).length)
    : { reused: 0, mirrored: 0, targetOnlyMirrors: 0 };
  return {notes:notes.sort((a,b)=>a.tick-b.tick || Number(a.lane)-Number(b.lane)),changes,repeatLanes};
}
