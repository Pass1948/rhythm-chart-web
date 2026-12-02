import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AnalysisResult, Candidate } from '../src/analysis/types.ts';
import type { ChartNote } from '../src/core/schema.ts';
import { BpmMap } from '../src/core/timing.ts';
import { generateChart, resolveOptions } from '../src/generate/generate.ts';
import { assignNotes } from '../src/generate/lanes4.ts';
import { thumbIssues, thumbRules } from '../src/generate/rules.ts';
import type { GenerateOptions, GenerateResult, GenerationChangeReason } from '../src/generate/types.ts';

const bpm = 162;
const duration = 20_000;
const meter = { tick: 0, bpm, beats_per_bar: 4, beat_unit: 4 };
const map = new BpmMap([meter]);
const candidate = (tick: number, strength = 1, duration_ms = 70): Candidate => ({
  time_ms: map.tickToMs(tick), strength, band: 'low', duration_ms,
});

function analyze(candidates: Candidate[]): AnalysisResult {
  return {
    version: '0.1.0', song: '162 BPM 기준선', audio_sha256: '', created_at: '',
    info: { sample_rate: 44_100, duration_ms: duration, lead_silence_ms: 0 },
    options: { detector: 'hybrid', sensitivity: 60, min_gap_ms: 75 },
    beats: { bpm_candidates: [], interval_cv: null, has_downbeats: false, librosa_bpm: bpm, beats_ms: [], beat_count: 0 },
    timing: { source: 'manual', bpm, audio_offset_ms: 0, auto: { bpm, audio_offset_ms: 0, before: { bpm, audio_offset_ms: 0 } }, user: null },
    candidates, candidate_count: candidates.length, warnings: [],
    grid_fit: { total: 0, fit: 0, percent: 0, division: 8, tolerance_ms: 30 },
    waveform: { step_ms: 20, duration_ms: duration, min: [], max: [] },
  };
}

const normal = [7680, 8160, 8640, 9120];
const fill = [7680, 7920, 8160, 8400];
const across = [11280, 11760, 12240];
const spaced = [15360, 19200, 23040, 26880, 30720, 34560, 38400];
const cases: { name: string; options: GenerateOptions; candidates: Candidate[]; kept: number; merged: number;
  chords: number; codes: Record<string, number> }[] = [
  {
    name: 'NORMAL 8분 교대', options: { difficulty: 'NORMAL', density_scale: 1.5 },
    candidates: normal.map(tick => candidate(tick)), kept: 2, merged: 0, chords: 0, codes: { R3: 2 },
  },
  {
    name: 'HARD 16분 필인 0→2→1→3', options: { difficulty: 'HARD' },
    candidates: fill.map(tick => candidate(tick)), kept: 2, merged: 0, chords: 0, codes: { R3: 2 },
  },
  {
    name: 'GLIITCH 16분 점프스트림', options: { difficulty: 'GLIITCH' }, kept: 11, merged: 1, chords: 1, codes: {}, candidates: [
      ...fill.map(tick => candidate(tick)), { ...candidate(fill[0]!, 0.8), band: 'high' },
      ...spaced.map(tick => candidate(tick, 0.5)),
    ],
  },
  {
    name: '마디 경계를 걸친 롱노트 후보', options: { difficulty: 'HARD' }, kept: 10, merged: 0, chords: 1, codes: {}, candidates: [
      ...across.map((tick, i) => candidate(tick, 1 - i * 0.1, i === 0 ? 1300 : 70)),
      ...spaced.map(tick => candidate(tick, 0.5)),
    ],
  },
];

const tap = (tick: number, lane: number, id: number): ChartNote => ({ tick, lane, id, type: 'tap' });
const patternCases = [
  { name: 'NORMAL 8분 교대', difficulty: 'NORMAL', notes: normal.map((tick, i) => tap(tick, [0, 2, 1, 3][i]!, i + 1)), codes: ['R3'] },
  { name: 'HARD 16분 필인', difficulty: 'HARD', notes: fill.map((tick, i) => tap(tick, [0, 2, 1, 3][i]!, i + 1)), codes: ['R1', 'R3', 'R5'] },
  { name: 'GLIITCH 16분 점프스트림', difficulty: 'GLIITCH', notes: [
    tap(7680, 0, 1), tap(7920, 1, 2), tap(7920, 2, 3), tap(8160, 3, 4), tap(8400, 0, 5),
  ], codes: ['R1', 'R5', 'R6', 'R7'] },
  { name: '마디 경계를 걸친 롱노트와 같은 손 입력', difficulty: 'HARD', notes: [
    { ...tap(11280, 0, 1), type: 'hold' as const, length_tick: 1920 },
    tap(11760, 1, 2), tap(12240, 2, 3), tap(13440, 1, 4),
  ], codes: ['L3', 'L5', 'R1', 'held_hand'] },
];

function verifyAccounting(result: GenerateResult, expectedCandidates: number) {
  const reasons = result.stats.drop_reasons!;
  const excluded = [reasons.grid, reasons.merged, reasons.outside_range, reasons.bar_budget, reasons.rules, reasons.repair_excluded];
  expect(reasons.candidate_count).toBe(expectedCandidates);
  expect(excluded.reduce((sum, reason) => sum + reason.count, reasons.kept_candidates)).toBe(expectedCandidates);
  expect(reasons.kept_candidates + reasons.extra_chord_notes).toBe(result.notes.length);
  for (const reason of [reasons.rules, reasons.repair_excluded, ...Object.values(reasons.repair)]) {
    expect(Object.values(reason.by_code).reduce((sum, count) => sum + count, 0)).toBe(reason.count);
  }
  const initialExclusions = result.options_used.change_reasons!.filter(reason => reason.stage === 'rules');
  expect(initialExclusions).toHaveLength(reasons.rules.count);
  expect(new Set(initialExclusions.map(reason => reason.tick)).size).toBe(initialExclusions.length);
}

describe('변경 전 162 BPM 기준선', () => {
  for (const { name, candidates, options, kept, merged, chords, codes } of cases) {
    it(name, () => {
      expect(candidates.every(c => c.time_ms > 2000 && c.time_ms < duration - 1000)).toBe(true);
      const result = generateChart(analyze(candidates), options);
      expect({ notes: result.notes, changes: result.options_used.changes }).toMatchSnapshot();
      verifyAccounting(result, candidates.length);
      expect(result.stats.drop_reasons).toMatchObject({
        kept_candidates: kept, extra_chord_notes: chords, merged: { count: merged }, rules: { by_code: codes },
      });
    });
  }

  it.each(patternCases)('$name 지정 입력열의 원래 규칙', ({ notes, difficulty, codes }) => {
    expect([...new Set(thumbIssues(notes, map, 0, thumbRules(difficulty)).map(issue => issue.code))].sort()).toEqual(codes);
  });

  it('합성 입력 128개의 기존 노트와 변경 내역', () => {
    const outputs: string[] = [];
    let seed = 947;
    const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
    for (let i = 0; i < 128; i++) {
      const candidates = Array.from({ length: i % 61 }, () => ({ ...candidate(0, random()), time_ms: random() * duration }));
      const result = generateChart(analyze(candidates), {
        difficulty: ['EASY', 'NORMAL', 'HARD', 'GLIITCH'][i % 4]!,
        audio_offset_ms: i % 2 ? -173 : 251,
        bpm_map: [{ ...meter, beats_per_bar: 3 }, { tick: 11520, bpm: 180, beats_per_bar: 6, beat_unit: 8 }],
      });
      outputs.push(JSON.stringify([result.notes, result.options_used.changes]));
      verifyAccounting(result, candidates.length);
    }
    expect(createHash('sha256').update(outputs.join('')).digest('hex')).toMatchSnapshot();
  });
});

describe('후보 탈락 집계', () => {
  it('같은 틱의 교체와 중복, 격자 실패, 범위 밖, 예산 초과를 한 번씩 센다', () => {
    const input = [candidate(7800), candidate(-480), candidate(51840), candidate(3840),
      candidate(7680, 0.5), candidate(7680, 1), candidate(7680, 0.7), candidate(8640, 0.3)];
    const result = generateChart(analyze(input), { density_scale: 0.25 });
    verifyAccounting(result, input.length);
    expect(result.stats.drop_reasons).toMatchObject({
      grid: { count: 1, samples: [{ tick: 7800 }] },
      merged: { count: 2, samples: [{ tick: 7680 }] },
      outside_range: { count: 3, samples: [{ tick: -480 }, { tick: 51840 }, { tick: 3840 }] },
      bar_budget: { count: 1, samples: [{ tick: 8640 }] },
    });
    expect(result.stats.process).toMatchObject({ dropped_grid: 3, dropped_merged: 2, dropped_range: 3, dropped_bar_budget: 1 });
    expect(result.notes.map(n => n.tick)).toEqual([7680]);
  });

  it('생성 범위와 곡 여백을 적용하고 경계에 맞는 노트는 유지한다', () => {
    const ticks = [7200, 7680, 11520, 12000];
    const result = generateChart(analyze(ticks.map(tick => candidate(tick))), {
      range_start_ms: Math.round(map.tickToMs(7680)) - 2000,
      range_end_ms: Math.round(map.tickToMs(11520)) + 1000,
    });
    verifyAccounting(result, ticks.length);
    expect(result.stats.drop_reasons?.outside_range).toEqual({ count: 2, samples: [{ tick: 7200 }, { tick: 12000 }] });
    expect(result.notes.map(n => n.tick)).toEqual([7680, 11520]);
  });

  it('대표 위치를 원인마다 서로 다른 위치 최대 5개로 제한한다', () => {
    const offGrid = Array.from({ length: 8 }, (_, i) => candidate(7800 + i * 480));
    const input = [offGrid[0]!, ...offGrid, ...Array.from({ length: 9 }, () => candidate(7680))];
    const result = generateChart(analyze(input));
    verifyAccounting(result, input.length);
    expect(result.stats.drop_reasons?.grid).toEqual({ count: 9, samples: offGrid.slice(0, 5).map(c => ({ tick: map.msToTickInt(c.time_ms) })) });
    expect(result.stats.drop_reasons?.merged).toEqual({ count: 8, samples: [{ tick: 7680 }] });
  });

  it('빈 분석에도 0개 집계를 반환한다', () => {
    const result = generateChart(analyze([]));
    verifyAccounting(result, 0);
    expect(result.options_used.change_reasons).toEqual([]);
  });

  it.each<{ code: string; ticks: number[]; rules: Record<string, number>; droppedTick: number }>([
    { code: 'R1', ticks: [7680, 8160, 8640], rules: { handGap: 500, window: 10 }, droppedTick: 8160 },
    { code: 'R5', ticks: [7680, 8160], rules: { handGap: 0, window: 1 }, droppedTick: 8160 },
    { code: 'R8', ticks: [7680, 8640, 9600], rules: { handGap: 0, window: 10, handNps: 1 }, droppedTick: 9600 },
  ])('$code 제외는 네 레인 시도에 걸쳐 한 번만 센다', ({ code, ticks, rules, droppedTick }) => {
    const result = generateChart(analyze(ticks.map(tick => candidate(tick))), {
      difficulty: 'HARD', rule_overrides: { globalGap: 0, laneGap: 0, ...rules },
    });
    verifyAccounting(result, ticks.length);
    expect(result.stats.drop_reasons?.rules).toEqual({ count: 1, by_code: { [code]: 1 }, samples: [{ tick: droppedTick, code }] });
    expect(result.options_used.change_reasons).toEqual([{ change_index: 0, tick: droppedTick, stage: 'rules', code }]);
    expect(result.options_used.changes).toEqual([{ tick: droppedTick, action: '제외' }]);
  });

  it('보정에서 노트 제외와 롱노트 단타 전환의 규칙과 노트 ID를 기록한다', () => {
    const tick = 7680;
    const input = [{ ...candidate(tick), tick, err_ms: 0 }];
    const opt = resolveOptions({ difficulty: 'HARD', rule_overrides: { chord: 0, hold: 0 } });
    const reasons: GenerationChangeReason[] = [];
    // 공개 옵션의 상한을 우회해 보정 루프에 도달하도록 배치 단계의 내부 값을 직접 지정한다.
    const chord = assignNotes(input, map, 0, duration - 1000, { ...opt, chord: 100 }, reason => reasons.push(reason));
    const hold = assignNotes(input, map, 0, duration - 1000, { ...opt, ratios: { tap: 0, hold: 100 } }, reason => reasons.push(reason));
    const laterTick = 17280;
    const wideGap = assignNotes([...input, { ...candidate(laterTick), tick: laterTick, err_ms: 0 }],
      map, 0, duration - 1000, { ...opt, rules: { ...opt.rules, globalGap: 4000 } }, reason => reasons.push(reason));
    expect(chord.notes).toEqual([tap(tick, 2, 2)]);
    expect(hold.notes).toEqual([tap(tick, 0, 1)]);
    expect(wideGap.notes).toEqual([tap(tick, 0, 1)]);
    expect(reasons).toEqual([
      { change_index: 0, tick, stage: 'removed', code: 'R7', note_id: 1 },
      { change_index: 1, tick, stage: 'to_tap', code: 'L5', note_id: 1 },
      { change_index: 0, tick: laterTick, stage: 'removed', code: 'R3', note_id: 2 },
    ]);
  });
});
