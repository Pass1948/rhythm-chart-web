import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AnalysisResult, Candidate } from '../src/analysis/types.ts';
import type { ChartNote } from '../src/core/schema.ts';
import { BpmMap } from '../src/core/timing.ts';
import { validateIssues } from '../src/core/validate.ts';
import { generateChart, resolveOptions } from '../src/generate/generate.ts';
import { assignNotes } from '../src/generate/lanes4.ts';
import { selectFillBundles } from '../src/generate/noteTypes.ts';
import { musicalPatternIssues, placeFillPattern, repeatsPattern } from '../src/generate/patterns.ts';
import { claimFillRuns, findFillRuns, thumbIssues, thumbRules } from '../src/generate/rules.ts';
import * as ruleChecks from '../src/generate/rules.ts';
import { sanitizeGenOverrides } from '../src/generate/ruleFields.ts';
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
    candidates: normal.map(tick => candidate(tick)), kept: 4, merged: 0, chords: 0, codes: {},
  },
  {
    name: 'HARD 16분 필인 0→2→1→3', options: { difficulty: 'HARD' },
    candidates: fill.map(tick => candidate(tick)), kept: 4, merged: 0, chords: 0, codes: {},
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

it('only accepts a fast staircase or same-lane repeat with a matching sound', () => {
  const notes = [tap(0, 0, 1), tap(240, 1, 2), tap(480, 2, 3), tap(960, 0, 4), tap(1440, 0, 5)];
  const percussion = { perc: 1, harm: 0, vocal: 0 };
  const harmony = { perc: 0, harm: 1, vocal: 0 };
  const sound = new Map(notes.map((note, i) => [note.tick, {
    ...candidate(note.tick),
    roles: i === 1 || i === 4 ? harmony : percussion,
  }]));
  expect(musicalPatternIssues(notes, sound, 960, 'GLIITCH').map(issue => issue.code))
    .toEqual(['mixed_staircase', 'mixed_jack']);
  sound.get(240)!.roles = percussion;
  sound.get(1440)!.roles = percussion;
  expect(musicalPatternIssues(notes, sound, 960, 'GLIITCH')).toEqual([]);
});

it('caps a HARD trill at nine taps even with consistent audio evidence', () => {
  const notes = Array.from({ length: 10 }, (_, i) => tap(i * 480, i % 2 ? 2 : 0, i + 1));
  const sound = new Map(notes.map(note => [note.tick, { ...candidate(note.tick), roles: { perc: 1, harm: 0, vocal: 0 } }]));
  expect(musicalPatternIssues(notes.slice(0, 9), sound, 960, 'HARD')).toEqual([]);
  expect(musicalPatternIssues(notes, sound, 960, 'HARD')).toContainEqual({
    code: 'trill_limit', note_ids: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  });
});

it('lets a trill alternate two sounds only when the sounds repeat with the lanes', () => {
  const notes = [tap(0, 0, 1), tap(480, 2, 2), tap(960, 0, 3), tap(1440, 2, 4)];
  const percussion = { perc: 1, harm: 0, vocal: 0 };
  const harmony = { perc: 0, harm: 1, vocal: 0 };
  const sound = new Map(notes.map(note => [note.tick, {
    ...candidate(note.tick), roles: note.lane === 0 ? percussion : harmony,
  }]));
  expect(musicalPatternIssues(notes, sound, 960, 'HARD')).toEqual([]);
  sound.get(960)!.roles = harmony;
  expect(musicalPatternIssues(notes, sound, 960, 'HARD')).toEqual([{ code: 'mixed_trill', note_ids: [1, 2, 3, 4] }]);
});

describe('2단계 검토 재현', () => {
  it('필인이 있는 긴 채보에서 후보 검사는 주변 노트만 받는다', () => {
    const tail = 80 * 960;
    const lateTap = 9600 + tail - 960;
    const ticks = [...fill, ...Array.from({ length: 80 }, (_, i) => 9600 + i * 960),
      ...fill.map(tick => tick + 9600 + tail)];
    const inspect = vi.spyOn(ruleChecks, 'thumbIssues');
    try {
      const { notes } = assignNotes(ticks.map(tick => ({ ...candidate(tick, tick === lateTap ? 1 : 0.8), tick, err_ms: 0 })),
        map, 0, map.tickToMs(ticks.at(-1)! + 960), resolveOptions({ difficulty: 'GLIITCH', hold_percent: 0 }));
      const finalTick = ticks.at(-1)!;
      expect(notes.map(note => note.tick)).toContain(finalTick);
      for (const tick of [lateTap, finalTick]) {
        const checks = inspect.mock.calls.filter(([list]) => list.at(-1)?.tick === tick && list.length < notes.length);
        expect(checks.length).toBeGreaterThan(0);
        expect(checks.every(([list]) => list.every(note => note.tick >= tick - 12 * 960))).toBe(true);
        if (tick === lateTap) {
          expect(checks.some(([list]) => list.filter(note => note.tick === lateTap).length === 2)).toBe(true);
        }
      }
    } finally {
      inspect.mockRestore();
    }
  });

  it('검사 범위가 앞선 HARD 필인 중간에 걸쳐도 뒤쪽 단타를 남긴다', () => {
    const ticks = [14880, 15120, 15360, 15600, 23040];
    const input = ticks.map(tick => ({ ...candidate(tick), tick, err_ms: 0 }));
    const result = assignNotes(input, map, 0, duration - 1000, resolveOptions({ difficulty: 'HARD' }));
    expect(result.notes.map(note => note.tick)).toEqual(ticks);
    expect(result.changes).toEqual([]);
  });

  it('예산이 남아도 같은 마디에서 뒤쪽의 강한 HARD 필인이 살아남는다', () => {
    const strong = fill.map(tick => tick + 1920);
    const candidates = [...fill.map(tick => candidate(tick, 0.4)), ...strong.map(tick => candidate(tick, 0.9))];
    const result = generateChart(analyze(candidates), { difficulty: 'HARD', density_scale: 1.5 });
    expect(result.stats.drop_reasons?.bar_budget.count).toBe(0);
    expect(result.notes.map(note => note.tick)).toEqual(expect.arrayContaining(strong));
    expect(result.validation).toMatchObject({ error_count: 0, warning_count: 0 });
  });

  it('기본 간격을 지키는 앞쪽 단타가 변속 경계를 넘는 강한 HARD 필인 예외를 선점하지 않는다', () => {
    const tempo = new BpmMap([{ ...meter, bpm: 140 }, { ...meter, tick: 11520 }]);
    const weak = [7680, 7920, 8160], strong = [11280, 11520, 11760, 12000];
    const candidates = [...weak, ...strong].map(tick => ({
      ...candidate(tick, tick < strong[0]! ? 0.4 : 0.9), time_ms: tempo.tickToMs(tick),
    }));
    const result = generateChart(analyze(candidates), { difficulty: 'HARD', density_scale: 1.5, bpm_map: tempo.toList() });
    expect(result.stats.drop_reasons?.bar_budget.count).toBe(0);
    expect(result.notes.map(note => note.tick)).toEqual([...weak, ...strong]);
    expect(result.validation).toMatchObject({ error_count: 0, warning_count: 0 });
  });

  it.each([172, 176.4])('%s BPM HARD에서 배치 불가능한 필인에 예산과 편집기 예외를 쓰지 않는다', bpm => {
    const fast = new BpmMap([{ ...meter, bpm }]);
    const ranked = fill.map(tick => ({ ...candidate(tick, 0.4), tick, err_ms: 0 }));
    const r = thumbRules('HARD');
    const { chart } = generateChart(analyze([]), { difficulty: 'HARD', bpm_map: fast.toList() });
    chart.difficulties[0]!.notes = fill.map((tick, i) => tap(tick, [0, 2, 1, 3][i]!, i + 1));
    expect(placeFillPattern(fill, [], 1, fast, 0, r)).toBeUndefined();
    expect.soft(selectFillBundles(new Map([[7680, { ranked, budget: 4 }]]), fast, 0, r).size).toBe(0);
    expect.soft(validateIssues(chart).map(issue => issue.code)).toContain('R3');
  });

  it.each(['chord before', 'chord after', 'hold before', 'hold after'])('GLIITCH 필인 경계를 유지한다 (%s)', kind => {
    const fast = new BpmMap([{ ...meter, bpm: 172 }]);
    const firstId = 1, lastId = fill.length;
    const notes = fill.map((tick, i) => tap(tick, [0, 2, 1, 3][i]!, firstId + i));
    const adjacent = kind.endsWith('before') ? fill[0]! - 120 : fill.at(-1)! + 120;
    if (kind.startsWith('chord')) notes.push(tap(adjacent, 0, 5), tap(adjacent, 2, 6));
    else notes.push({ ...tap(adjacent, 3, 5), type: 'hold', length_tick: 240 });
    notes.sort((a, b) => a.tick - b.tick);
    const { chart } = generateChart(analyze([]), { difficulty: 'GLIITCH', bpm_map: fast.toList() });
    chart.difficulties[0]!.notes = notes;
    const r3 = validateIssues(chart).filter(issue => issue.code === 'R3');
    expect(r3.some(issue => issue.note_ids.every(id => id >= firstId && id <= lastId))).toBe(false);
    expect(r3.some(issue => issue.note_ids.includes(5))).toBe(true);
  });

  it('GLITCH 고급 설정을 기존 GLIITCH 키로 저장한다', () => {
    expect(sanitizeGenOverrides({ GLITCH: { density: 75 }, unified: { GLITCH: { density: 60 } } }))
      .toEqual({ GLIITCH: { density: 75 } });
    expect(sanitizeGenOverrides({ unified: { GLITCH: { rules: { nps: 9 } } } }))
      .toEqual({ GLIITCH: { rules: { nps: 9 } } });
    expect(sanitizeGenOverrides({ GLITCH: { density: 75 }, GLIITCH: { density: 60 } }))
      .toEqual({ GLIITCH: { density: 60 } });
  });
});
const patternCases = [
  { name: 'NORMAL 8분 교대', difficulty: 'NORMAL', notes: normal.map((tick, i) => tap(tick, [0, 2, 1, 3][i]!, i + 1)), codes: [] },
  { name: 'HARD 16분 필인', difficulty: 'HARD', notes: fill.map((tick, i) => tap(tick, [0, 2, 1, 3][i]!, i + 1)), codes: [] },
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
      expect(result.validation).toMatchObject({ error_count: 0, warning_count: 0 });
      expect(result.stats.drop_reasons).toMatchObject({
        kept_candidates: kept, extra_chord_notes: chords, merged: { count: merged }, rules: { by_code: codes },
      });
    });
  }

  it.each(patternCases)('$name 입력열을 공용 규칙과 편집기가 같은 코드로 판정한다', ({ notes, difficulty, codes }) => {
    const { chart } = generateChart(analyze([]), { difficulty });
    chart.difficulties[0]!.notes = notes;
    const shared = thumbIssues(notes, map, 0, resolveOptions({ difficulty }).rules);
    const editor = validateIssues(chart);
    expect([...new Set(shared.map(issue => issue.code))].sort()).toEqual(codes);
    expect(editor.map(({ code, level, note_ids }) => ({ code, level, note_ids })))
      .toEqual(shared.map(({ code, level, note_ids }) => ({ code, level, note_ids })));
  });

  it('합성 입력 128개의 기존 노트와 변경 내역', () => {
    const outputs: string[] = [];
    const preserved: string[] = [];
    // NORMAL fixtures intentionally changed when alternating eighth notes were introduced.
    const changed = new Set([25,33,37,41,49,53,57,81,85,89,101,105,109,121]);
    let seed = 947;
    const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
    for (let i = 0; i < 128; i++) {
      const candidates = Array.from({ length: i % 61 }, () => ({ ...candidate(0, random()), time_ms: random() * duration }));
      const result = generateChart(analyze(candidates), {
        difficulty: ['EASY', 'NORMAL', 'HARD', 'GLIITCH'][i % 4]!,
        audio_offset_ms: i % 2 ? -173 : 251,
        bpm_map: [{ ...meter, beats_per_bar: 3 }, { tick: 11520, bpm: 180, beats_per_bar: 6, beat_unit: 8 }],
      });
      const output = JSON.stringify([result.notes, result.options_used.changes]);
      outputs.push(output);
      if (i % 4 !== 3 && !changed.has(i)) preserved.push(output);
      if (i % 4 !== 3 && changed.has(i)) {
        expect(result.difficulty.name).toBe('NORMAL');
        expect(result.notes.some((n, index, notes) => {
          const prev = notes[index - 1];
          return prev && n.tick - prev.tick === 480 && (Number(n.lane) < 2) !== (Number(prev.lane) < 2);
        })).toBe(true);
      }
      verifyAccounting(result, candidates.length);
      expect(result.validation.error_count).toBe(0);
    }
    // Preserve the lower-difficulty cases captured before the GLIITCH update.
    expect(createHash('sha256').update(preserved.join('')).digest('hex'))
      .toBe('df1792b45990b2ed1a96ead749676fb10dfb8ee97722317f6b1106fd32a05fbd');
    expect(createHash('sha256').update(outputs.join('')).digest('hex')).toMatchSnapshot();
  });
});

describe('난이도별 입력 허용', () => {
  it('NORMAL 8분 교대 네 타를 유지하고 검사 경고가 없다', () => {
    const result = generateChart(analyze(normal.map(tick => candidate(tick))),
      { difficulty: 'NORMAL', density_scale: 1.5 });
    expect(result.notes.map(n => n.tick)).toEqual(normal);
    expect(result.validation).toMatchObject({ error_count: 0, warning_count: 0 });
  });

  it('HARD 16분 필인을 마디 경계에서도 묶어 유지한다', () => {
    const ticks = [11040, 11280, 11520, 11760];
    const result = generateChart(analyze(ticks.map(tick => candidate(tick))), { difficulty: 'HARD' });
    expect(result.notes.map(n => n.tick)).toEqual(ticks);
    expect(result.validation).toMatchObject({ error_count: 0, warning_count: 0 });
  });

  it('HARD 필인 앞뒤의 한 박 쉼과 양손 교대를 검사한다', () => {
    const notes = fill.map((tick, i) => tap(tick, [0, 2, 1, 3][i]!, i + 1));
    const issues = (list: ChartNote[]) => thumbIssues(list, map, 0, thumbRules('HARD')).map(i => i.code);
    expect(issues(notes)).toEqual([]);
    expect(issues([tap(fill[0]! - 960, 3, 5), ...notes, tap(fill[3]! + 960, 0, 6)])).toEqual([]);
    expect(issues([...notes, tap(fill[0]! - 720, 3, 5)])).toContain('R3');
    expect(issues([...notes, tap(fill[3]! + 720, 0, 6)])).toContain('R3');
    expect(issues(notes.map((n, i) => i === 1 ? { ...n, lane: 1 } : n))).toContain('R3');
    expect(issues([...notes, tap(fill[2]!, 2, 5)])).toContain('R3');
    expect(issues(notes.map((n, i) => i === 2 ? { ...n, type: 'hold', length_tick: 1920 } : n))).toContain('R3');
  });

  it('GLITCH와 GLIITCH에 16분 계단과 짧은 두 레인 트릴을 허용한다', () => {
    for (const lanes of [[0, 1, 2, 3], [0, 2, 0, 2]]) {
      const notes = fill.map((tick, i) => tap(tick, lanes[i]!, i + 1));
      for (const difficulty of ['GLITCH', 'GLIITCH']) {
        expect(thumbIssues(notes, map, 0, thumbRules(difficulty))).toEqual([]);
      }
    }
  });

  it('allows nine GLIITCH trill taps at 162 BPM while enforcing lane and burst limits', () => {
    const ticks = Array.from({ length: 9 }, (_, i) => 7680 + i * 240);
    const result = generateChart(analyze(ticks.slice(0, 8).map(tick => candidate(tick))), { difficulty: 'GLITCH' });
    expect(result.difficulty.name).toBe('GLIITCH');
    expect(result.notes.map(n => n.tick)).toEqual(ticks.slice(0, 8));
    expect(result.validation).toMatchObject({ error_count: 0, warning_count: 0 });
    const r = thumbRules('GLIITCH');
    const trill = ticks.map((tick, i) => tap(tick, i % 2 * 2, i + 1));
    expect(thumbIssues(trill.slice(0, 8), map, 0, r)).toEqual([]);
    expect(thumbIssues(trill, map, 0, r)).toEqual([]);
    const fasterTrill = new BpmMap([{ ...meter, bpm: 220 }]);
    expect(thumbIssues(trill, fasterTrill, 0, r).map(i => i.code)).toContain('R2');
    const fast = new BpmMap([{ ...meter, bpm: 240 }]);
    expect(thumbIssues(trill.slice(0, 5), fast, 0, r).map(i => i.code)).toContain('R5');
  });

  it('NORMAL의 150ms 허용은 정확한 8분 양손 교대에만 적용한다', () => {
    const r = thumbRules('NORMAL');
    const first = tap(7680, 0, 1);
    const at = (tempo: number, n: ChartNote) => thumbIssues([first,n], new BpmMap([{ ...meter, bpm: tempo }]), 0, r);
    expect(at(200, tap(8160, 2, 2))).toEqual([]);
    expect(at(202, tap(8160, 2, 2)).map(i => i.code)).toContain('R3');
    expect(at(162, tap(8160, 1, 2)).map(i => i.code)).toContain('R3');
    expect(at(162, tap(8159, 2, 2)).map(i => i.code)).toContain('R3');
  });

  it('명시한 고급 간격을 생성기의 패턴 예외가 낮추지 않는다', () => {
    const opts = { difficulty: 'HARD', rule_overrides: { globalGap: 100 } };
    const result = generateChart(analyze(fill.map(tick => candidate(tick))), opts);
    expect(result.notes.map(n => n.tick)).toEqual([7680,8160]);
    const normalOverride = resolveOptions({ difficulty: 'NORMAL', rule_overrides: { globalGap: 200 } });
    expect(thumbIssues([tap(7680,0,1), tap(8160,2,2)], map, 0, normalOverride.rules).map(i => i.code)).toEqual(['R3']);
  });

  it('필인 전체가 예산에 맞아야 마디별로 원래 고른 정박과 함께 선택된다', () => {
    const ticks = [...fill, 9600, 10560];
    const ranked = ticks.map((tick, i) => ({ ...candidate(tick, i < 4 ? 0.3 : 1), tick, err_ms: 0 }))
      .sort((a,b) => b.strength - a.strength || a.tick - b.tick);
    const r = thumbRules('HARD');
    expect([...selectFillBundles(new Map([[7680, { ranked, budget: 5 }]]), map, 0, r)]).toEqual([]);
    expect([...selectFillBundles(new Map([[7680, { ranked, budget: 6 }]]), map, 0, r)]).toEqual(fill);
  });

  it('경계를 넘는 묶음은 두 마디의 예산과 마디당 한 묶음 제한을 모두 사용한다', () => {
    const snapped = (tick: number) => ({ ...candidate(tick), tick, err_ms: 0 });
    const left = [11280].map(snapped);
    const right = [11520, 11760, 12000, 12960, 13200, 13440].map(snapped);
    const r = thumbRules('HARD');
    const bars = (budget: number) => new Map([[7680, { ranked: left, budget }], [11520, { ranked: right, budget: 6 }]]);
    expect([...selectFillBundles(bars(0), map, 0, r)]).toEqual([12960, 13200, 13440]);
    expect([...selectFillBundles(bars(1), map, 0, r)]).toEqual([11280, 11520, 11760, 12000]);
    const runs = findFillRuns([...left,...right], map, 0, r);
    expect(runs).toHaveLength(2);
    expect(claimFillRuns(runs, map, r.fill!)).toEqual([runs[0]]);
  });

  it('이전 마디의 마지막 손과 홀드를 고려하고 같은 패턴의 세 번째 반복을 변주한다', () => {
    const ticks = fill.map(tick => tick + 7680);
    const r = thumbRules('HARD');
    const motif = [0,2,1,3];
    const prior = [7680,11520].flatMap((start, j) =>
      motif.map((lane, i) => tap(start + i * 240, lane, j * 4 + i + 1)));
    expect(repeatsPattern(prior, ticks.map((tick, i) => tap(tick, motif[i]!, i + 9)))).toBe(true);
    const changed = placeFillPattern(ticks, prior, 9, map, 0, r)!;
    expect(changed.map(n => n.lane)).not.toEqual(motif);
    expect(repeatsPattern(prior, changed)).toBe(false);
    expect(thumbIssues([...prior,...changed], map, 0, r)).toEqual([]);
    expect(placeFillPattern(ticks, [tap(13920, 0, 1)], 2, map, 0, r)?.[0]?.lane).toBe(2);
    const held: ChartNote = { ...tap(13920, 0, 1), type: 'hold', length_tick: 2880 };
    expect(placeFillPattern(ticks, [held], 2, map, 0, { ...r, hold: 100 })).toBeUndefined();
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
