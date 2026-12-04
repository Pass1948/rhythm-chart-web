import { loadPresets } from '../core/config.ts';
import type { Presets } from '../core/config.ts';
import { RESOLUTION, newChart } from '../core/schema.ts';
import type { ChartNote, ChartV2 } from '../core/schema.ts';
import { BpmMap } from '../core/timing.ts';
import { ERROR, validateIssues } from '../core/validate.ts';
import { pyRound } from '../core/util.ts';
import type { AnalysisResult } from '../analysis/types.ts';
import { AnalysisError } from '../analysis/types.ts';
import { snapCandidates, selectByBarBudget } from './noteTypes.ts';
import { assignNotes } from './lanes4.ts';
import { fields } from './ruleFields.ts';
import { generationDifficultyKey, thumbRules } from './rules.ts';
import { applyMusicalEvidence, GLIITCH_ONSET_STRENGTH, ONSET_STRENGTH } from './evidence.ts';
import { projectStructure, reuseRhythms } from './structure.ts';
import { addAutomaticSlides } from './slides.ts';
import type { CodedDropReasonCount, DropReasonCount, GenerateOptions, GenerateResult, GenerationChangeReason,
  GenerationDropReasons, NpsStats, TypeStats, ValidationSummary } from './types.ts';

export function resolveOptions(options:GenerateOptions={}, presets:Presets=loadPresets()) {
  const difficulty = generationDifficultyKey(options.difficulty ?? 'NORMAL');
  const cfg=presets.difficulties[difficulty];
  if (!cfg) throw new AnalysisError('알 수 없는 난이도입니다.');
  const rules={...thumbRules(difficulty)};
  const overrides = options.rule_overrides ?? {};
  for (const [key,value] of Object.entries(overrides)) {
    const field = fields.find(f => f.key === key);
    if (!field || !Number.isFinite(value) || value < 0 || value > field.max || !Number.isInteger(value / field.step)) {
      throw new AnalysisError('고급 규칙 값을 확인하세요: '+key);
    }
    rules[field.key] = value;
  }
  if (overrides.globalGap !== undefined) delete rules.eighthAlternateGap;
  if (rules.fill) {
    const { globalGap, handGap, laneGap, window } = overrides;
    rules.fill = {
      ...rules.fill,
      globalGap: globalGap ?? rules.fill.globalGap,
      handGap: handGap ?? rules.fill.handGap,
      laneGap: laneGap ?? rules.fill.laneGap,
      window: window ?? rules.fill.window,
    };
  }
  const tolerance: number=presets.generation.grid_tolerance_presets[options.grid_tolerance ?? 'strict'];
  if (!tolerance) throw new AnalysisError('박자 맞춤 값을 확인하세요.');
  const grid=Number(options.grid_division ?? cfg.grid_division);
  if (![4,8,12,16,24,32].includes(grid)) throw new AnalysisError('격자를 확인하세요.');
  const density=Number(options.density_scale ?? 1);
  if (!(density>0 && density<=2)) throw new AnalysisError('노트 양을 확인하세요.');
  const hold=Math.min(rules.hold,Math.max(0,options.hold_percent ?? rules.hold));
  return {difficulty,rules,grid_division:grid,tolerance,density,nps:cfg.nps_base*density,
    chord:Math.min(rules.chord,Math.max(0,options.four_key_simultaneous ?? rules.chord)),
    ratios:{tap:100-hold,hold},key_mode:4,design_mode:'unified'};
}
export function npsStats(notes: ChartNote[], bpmMap: BpmMap): NpsStats {
  if (!notes.length) return { avg: 0.0, max: 0.0, p90: 0.0 };
  const times = notes.flatMap(n => [n.tick, ...(n.slide_points ?? []).map(point => n.tick + point.offset_tick)])
    .map(tick => bpmMap.tickToMs(tick) / 1000.0).sort((a, b) => a - b);
  const span = Math.max(times[times.length - 1]! - times[0]!, 1.0);
  const counts: number[] = [];
  let j = 0;
  for (let i = 0; i < times.length; i++) {
    while (times[i]! - times[j]! >= 1.0) j += 1;
    counts.push(i - j + 1);
  }
  const perSec = new Array<number>(Math.floor(times[times.length - 1]! - times[0]!) + 1).fill(0);
  for (const t of times) perSec[Math.floor(t - times[0]!)]! += 1;
  const sorted = [...perSec].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * 0.9;
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  const p90 = sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
  return { avg: Math.round((times.length / span) * 100) / 100, max: Math.max(...counts), p90 };
}

/** 노트 종류별 개수와 실제 비율(%). */
export function typeStats(notes: ChartNote[]): TypeStats {
  const total = notes.length;
  const out: TypeStats = { total, tap: 0, hold: 0, tap_percent: 0, hold_percent: 0 };
  for (const t of ['tap', 'hold'] as const) {
    const c = notes.filter((n) => n.type === t).length;
    out[t] = c;
    out[`${t}_percent`] = total ? Math.round((1000.0 * c) / total) / 10 : 0.0;
  }
  return out;
}

/** 02단계 검증을 실행해 오류·경고 요약을 만든다. */
export function validationSummary(chart: ChartV2, limit = 30): ValidationSummary {
  const issues = validateIssues(chart);
  return {
    error_count: issues.filter((i) => i.level === ERROR).length,
    warning_count: issues.filter((i) => i.level !== ERROR).length,
    items: issues.slice(0, limit),
  };
}

const reasonCount = (): DropReasonCount => ({ count: 0, samples: [] });
const codedCount = (): CodedDropReasonCount => ({ ...reasonCount(), by_code: {} });

function recordReason(reason: DropReasonCount | CodedDropReasonCount, tick: number, code?: string) {
  reason.count++;
  if (reason.samples.length < 5 && !reason.samples.some(sample => sample.tick === tick && sample.code === code)) {
    reason.samples.push(code === undefined ? { tick } : { tick, code });
  }
  if (code && 'by_code' in reason) {
    const counts = reason.by_code;
    counts[code] = (counts[code] ?? 0) + 1;
  }
}

export function generateChart(analysis:AnalysisResult, options:GenerateOptions={}):GenerateResult {
  if (!analysis) throw new AnalysisError('먼저 분석을 해 주세요.');
  const opt=resolveOptions(options), timing=analysis.timing;
  const map=new BpmMap(options.bpm_map?.length ? options.bpm_map : [{tick:0,bpm:timing.bpm,beats_per_bar:4,beat_unit:4}]);
  const offset=options.audio_offset_ms ?? timing.audio_offset_ms;
  const duration=analysis.info.duration_ms;
  const start=Math.max(0,options.range_start_ms ?? 0)+2000;
  const end=Math.min(duration,options.range_end_ms ?? duration)-1000;
  const step=4*RESOLUTION/opt.grid_division;
  const reasons: GenerationDropReasons = {
    candidate_count: analysis.candidates.length, kept_candidates: 0, extra_chord_notes: 0,
    grid: reasonCount(), merged: reasonCount(), outside_range: reasonCount(), bar_budget: reasonCount(),
    rules: codedCount(), repair_excluded: codedCount(),
    repair: { removed: codedCount(), to_tap: codedCount(), moved: codedCount() },
  };
  const hasMusicalEvidence = analysis.candidates.some(c => c.roles !== undefined || c.sustain_ms_role !== undefined);
  const [snapped,droppedGrid]=snapCandidates(analysis.candidates,map,offset,duration,step,opt.tolerance,
    (stage, tick) => {
      if (stage === 'onset_support') recordReason(reasons.rules, tick, stage);
      else recordReason(reasons[stage], tick);
    }, hasMusicalEvidence ? (opt.difficulty === 'GLIITCH' ? GLIITCH_ONSET_STRENGTH : ONSET_STRENGTH) : undefined);
  for (const tick of snapped.keys()) {
    const time=pyRound(map.tickToMs(tick)+offset);
    if(time<start || time>end) {
      snapped.delete(tick);
      recordReason(reasons.outside_range, tick);
    }
  }
  const snappedCount = snapped.size;
  const strong = [...snapped.keys()].filter(t => (t - map.entryAt(t).tick) % RESOLUTION === 0);
  const evidence = hasMusicalEvidence ? applyMusicalEvidence(snapped, map, opt.difficulty,
    (code, tick) => recordReason(reasons.rules, tick, code)) : undefined;
  const structure = analysis.structure ? projectStructure(analysis.structure, map, offset) : undefined;
  let selectedFillTicks: ReadonlySet<number> | undefined;
  const [budgeted]=selectByBarBudget(snapped,map,opt.nps,opt.rules.nps,0,
    p=>p<0.1 ? 0.75+p*2.5 : 1+Math.max(0,p-0.5)*0.4,true,
    { rules: opt.rules, offset, onFillSelection: ticks => { selectedFillTicks = ticks; },
      sectionWeightAtMs: structure?.energyAtMs });
  const repeatRhythms = structure ? reuseRhythms(budgeted, snapped, map, structure.repeats,
    map.msToTick(start - offset - 0.5), map.msToTick(end - offset + 0.5)) : undefined;
  const selected = repeatRhythms?.candidates ?? budgeted;
  const changeReasons: GenerationChangeReason[] = [];
  const repairExclusions = new Map<number, string>();
  const {notes: assigned,changes,repeatLanes}=assignNotes(selected,map,offset,end,opt, reason => {
    const { stage, tick, code } = reason;
    changeReasons.push(reason);
    recordReason(stage === 'rules' ? reasons.rules : reasons.repair[stage], tick, code);
    if (stage === 'removed') repairExclusions.set(tick, code);
  }, selectedFillTicks, evidence, structure && repeatRhythms && {
    weightAtTick: structure.sections.length > 1 ? tick => structure.energyAtMs(map.tickToMs(tick) + offset) : undefined,
    repeats: repeatRhythms.reused,
  });
  const budgetTicks = new Set(selected.map(c => c.tick));
  for (const tick of snapped.keys()) if (!budgetTicks.has(tick)) {
    changes.push({tick,action:"마디 예산으로 제외"});
    recordReason(reasons.bar_budget, tick);
  }
  const chart=newChart(analysis.song,'','',Math.round(duration),offset);
  if (structure) chart.sections = structure.markers;
  chart.keyMode=chart.lanes=4;
  chart.song.audio_sha256=analysis.audio_sha256 ?? '';
  chart.timing.bpm_map=map.toList();
  chart.timing.grid_map=hasMusicalEvidence ? map.entries.map(({ tick }) => ({tick,division:opt.grid_division})) :
    [{tick:0,division:opt.grid_division}];
  chart.difficulties=[{name:opt.difficulty,level:0,notes:assigned}];
  const automatic = hasMusicalEvidence && (opt.difficulty === 'HARD' || opt.difficulty === 'GLIITCH')
    ? addAutomaticSlides(chart, map, snapped, opt.rules, structure, {
      endTick: map.msToTick(end - offset), rests: evidence?.rests ?? [], holdPercent: opt.ratios.hold,
    }) : undefined;
  const notes = automatic?.notes ?? assigned;
  chart.difficulties[0]!.notes = notes;
  const omitted = new Set(automatic?.omitted.map(note => note.tick));
  const absorbed = new Set(automatic?.stats.absorption_slides.flatMap(slide => slide.absorbed_taps.map(tap => tap.note_id)));
  const stats=typeStats(notes), kept=new Set(assigned.filter(note => !omitted.has(note.tick)).map(n=>n.tick));
  for (const note of automatic?.omitted ?? []) {
    const { tick, id } = note;
    const isAbsorbed = absorbed.has(id);
    const code = isAbsorbed ? 'slide_absorbed_tap' : 'slide_secondary_tap';
    changeReasons.push({ change_index: changes.length, tick, stage: 'rules', code, note_id: id });
    changes.push({ tick, action: isAbsorbed ? '교대 단타를 슬라이드에 흡수' : '슬라이드 지속 구간에서 보조 단타 제외' });
    recordReason(reasons.rules, tick, code);
  }
  if (automatic) stats.slides = automatic.stats;
  for (const note of notes) {
    if (note.slide_points?.length) changes.push({ tick: note.tick, action: '슬라이드 롱노트' });
  }
  for (const [tick, code] of repairExclusions) {
    if (!kept.has(tick)) recordReason(reasons.repair_excluded, tick, code);
  }
  reasons.kept_candidates = kept.size;
  // A checkpoint at a selected onset represents one input, including a former chord.
  const retainedCheckpoints = notes.reduce((count, note) => count +
    (note.slide_points?.filter(point => kept.has(note.tick + point.offset_tick)).length ?? 0), 0);
  reasons.extra_chord_notes = notes.length + retainedCheckpoints - kept.size;
  stats.drop_reasons = reasons;
  if (structure && repeatRhythms) {
    stats.structure = {
      sections: structure.sections.length, repeat_candidates: structure.repeats.length,
      rhythms_reused: repeatRhythms.reused.length, lane_patterns_reused: repeatLanes.reused,
      mirrored_repeats: repeatLanes.mirrored,
      target_only_mirrors: repeatLanes.targetOnlyMirrors,
    };
  }
  stats.process={dropped_grid:droppedGrid,drop_ratio:snappedCount ? 1-kept.size/snappedCount : 0,
    strong_beat_retention:strong.length ? strong.filter(t=>kept.has(t)).length/strong.length : 1,
    dropped_merged:reasons.merged.count,dropped_range:reasons.outside_range.count,dropped_bar_budget:reasons.bar_budget.count,
    dropped_rules:reasons.rules.count,dropped_repair:reasons.repair_excluded.count};
  stats.nps=npsStats(notes,map);
  stats.design_mode='unified';
  stats.rule_problems=0;
  const slideMessage = stats.slides?.slides ? `, 슬라이드 ${stats.slides.slides}개` : '';
  return {notes,chart,difficulty:chart.difficulties[0]!,stats,timing:{...chart.timing,audio_offset_ms:offset,source:timing.source},
    validation:validationSummary(chart,Infinity),messages:[`4키 노트 ${notes.length}개, 롱노트 ${stats.hold}개${slideMessage}`],
    options_used:{...opt,changes,change_reasons:changeReasons}};
}
