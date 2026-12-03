import type { ChartNote } from '../core/schema.ts';
import { RESOLUTION, ticksPerBar } from '../core/schema.ts';
import type { BpmMap } from '../core/timing.ts';
import type { GenerationChangeReason, RepairAction, SnappedCandidate } from './types.ts';
import type { resolveOptions } from './generate.ts';
import { barStartAt, claimFillRuns, findFillRuns, isEighthAlternateInterval, thumbIssues } from './rules.ts';
import { placeFillPattern, repeatsPattern } from './patterns.ts';
import { pyRound } from '../core/util.ts';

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

export function assignNotes(candidates:SnappedCandidate[], map:BpmMap, offset:number, end:number,
  opt:ReturnType<typeof resolveOptions>, report?: (reason: GenerationChangeReason) => void,
  selectedFillTicks?: ReadonlySet<number>) {
  const notes:ChartNote[]=[], changes:{tick:number,action:string}[]=[];
  const uses=[0,0,0,0];
  const r=opt.rules;
  const check=(list:ChartNote[])=>thumbIssues(list,map,offset,r).length===0;
  const ranks=[...candidates].sort((a,b)=> {
    const beat=(t:number)=>Number((t-map.entryAt(t).tick)%RESOLUTION===0);
    return beat(b.tick)-beat(a.tick) || b.strength-a.strength || a.tick-b.tick;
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
  const patterned = fillRuns.length > 0 || (r.eighthAlternateGap !== undefined && chronological.some((c,i) => {
    const prev = chronological[i - 1];
    return prev && isEighthAlternateInterval(prev.tick, c.tick, time(c.tick) - time(prev.tick), map, r);
  }));
  const fillTicks = new Set<number>();
  const placedFills: number[] = [];
  const tapRadius = Math.max(3000,r.run*150+300,r.handGap,r.laneGap);
  const maxFillNotes = r.fill?.maxNotes ?? 0;
  let id=1;
  for (const c of patterned ? chronological : ranks) {
    if (fillTicks.has(c.tick)) continue;
    const fill = byFillStart.get(c.tick);
    if (fill) {
      const prefix = contextWindow(notes, map, c.tick, fill.at(-1)!.tick, tapRadius, maxFillNotes);
      const assigned = placeFillPattern(fill.map(n => n.tick), notes, id, map, offset, r, prefix);
      if (assigned) {
        for (const n of assigned) {
          uses[Number(n.lane)]!++;
          fillTicks.add(n.tick);
          notes.push(n);
        }
        placedFills.push(c.tick);
        id += assigned.length;
        continue;
      }
    }
    const prev = patterned ? notes.at(-1) : undefined;
    const preferOtherHand = prev && (r.fill || isEighthAlternateInterval(prev.tick, c.tick, time(c.tick) - time(prev.tick), map, r));
    const lanes=[0,1,2,3].sort((a,b)=>{
      const handCount=(l:number)=>l<2 ? uses[0]!+uses[1]! : uses[2]!+uses[3]!;
      const sameHand = (lane: number) => Number((lane < 2) === (Number(prev?.lane) < 2));
      return (preferOtherHand ? sameHand(a)-sameHand(b) : 0) || handCount(a)-handCount(b) || uses[a]!-uses[b]! || a-b;
    });
    const nearby=patterned ? contextWindow(notes, map, c.tick, c.tick, tapRadius, maxFillNotes) :
      notes.filter(n=>Math.abs(map.tickToMs(c.tick)-map.tickToMs(n.tick))<=tapRadius);
    const n:ChartNote={id,tick:c.tick,lane:0,type:'tap'};
    if (patterned) {
      lanes.sort((a,b) => Number(repeatsPattern(notes, [{ ...n, lane: a }])) -
        Number(repeatsPattern(notes, [{ ...n, lane: b }])));
    }
    const failedCodes: string[][] = [];
    if (!lanes.some(lane => {
      n.lane = lane;
      const issues = thumbIssues([...nearby,n],map,offset,r);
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
    notes.push(n); id++;
  }
  notes.sort((a,b)=>a.tick-b.tick);
  // Chords are appended to notes, so keep a sorted onset index for local checks.
  const onsets = patterned ? notes.slice() : [];
  const chordsByTick = new Map<number, ChartNote>();
  const byTick=new Map(notes.map(n=>[n.tick,n]));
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
  for(const c of ranks) {
    if(chords+1>byTick.size*opt.chord/100) break;
    const n=byTick.get(c.tick);
    if(!n || fillTicks.has(n.tick)) continue;
    const other={...n,id};
    const lanes=Number(n.lane)<2 ? [2,3]:[0,1];
    const local=context(n);
    if(lanes.some(lane=>{other.lane=lane;return !thumbIssues([...local,other],map,offset,localRules).length;})) {
      chordsByTick.set(n.tick, other);
      notes.push(other);id++;chords++;
    }
  }
  notes.sort((a,b)=>a.tick-b.tick || a.id-b.id);
  let holds=0;
  const source = new Map(candidates.map(c => [c.tick,c]));
  const holdOrder = [...notes].sort((a,b) => {
    const x = source.get(a.tick)!, y = source.get(b.tick)!;
    return y.duration_ms-x.duration_ms || y.strength-x.strength || a.tick-b.tick || a.id-b.id;
  });
  for(const n of holdOrder) {
    if(holds+1>notes.length*opt.ratios.hold/100) break;
    if(fillTicks.has(n.tick)) continue;
    const ms=map.tickToMs(n.tick);
    const next=notes.find(x=>x.tick>n.tick && Number(x.lane)<2===(Number(n.lane)<2));
    const nextFill = placedFills.find(tick => tick > n.tick);
    const fillRest = nextFill === undefined ? Infinity : map.tickToMs(nextFill - map.resolution * r.fill!.restBeats);
    const limit=Math.min(end-offset,ms+r.maxHold,fillRest,next ? map.tickToMs(next.tick)-r.release : Infinity);
    const step=RESOLUTION/2;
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
    const issues = thumbIssues(notes,map,offset,r);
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
      if (thumbIssues(notes,map,offset,r).length < issues.length) {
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
  if (!check(notes)) throw new Error('생성 결과 규칙 검사 실패');
  return {notes:notes.sort((a,b)=>a.tick-b.tick || Number(a.lane)-Number(b.lane)),changes};
}
