import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {PyRandom} from '../src/generate/pyRandom.ts';
import {generateChart, resolveOptions} from '../src/generate/index.ts';
import type {GenerateOptions} from '../src/generate/index.ts';
import type {AnalysisResult, Candidate, RoleScores} from '../src/analysis/types.ts';
import {BpmMap} from '../src/core/timing.ts';
import {makeAnalysis} from './synth04e.ts';
import {chartMetrics} from '../src/generate/metrics.ts';
const REF_DIR = resolve('log/ref_python/out');
const manifestPath = resolve(REF_DIR, 'manifest.json');

const perc: RoleScores = { perc: 1, harm: 0, vocal: 0 };
const harm: RoleScores = { perc: 0, harm: 1, vocal: 0 };

function scored(time_ms: number, roles = perc, strength = 0.9, sustain_ms_role = 50): Candidate {
  return { time_ms, roles, strength, sustain_ms_role, band: 'low', duration_ms: 1500 };
}

it('EASY follows the locally dominant sound and can switch it in the next phrase', () => {
  const source = makeAnalysis([
    scored(2000), scored(3000), scored(4000, harm, 0.99), scored(5000),
    scored(8000, harm), scored(9000, harm), scored(10000, perc, 0.99), scored(11000, harm),
  ], 120, 0, 14000);
  const result = generateChart(source, { difficulty: 'EASY', hold_percent: 0 });
  expect(result.notes.map(note => note.tick)).toEqual([3840, 5760, 9600, 15360, 17280, 21120]);
});

it('enriched analysis does not fill a grid slot with a weak or distant onset', () => {
  const result = generateChart(makeAnalysis([
    scored(2000), scored(2500, perc, 0.05), scored(3044), scored(3500),
  ], 120, 0, 7000), { difficulty: 'NORMAL', grid_tolerance: 'loose', hold_percent: 0 });
  expect(result.notes.map(note => note.tick)).toEqual([3840, 6720]);
});

it('keeps a supported attack when a louder but distant candidate snaps to the same slot', () => {
  const result = generateChart(makeAnalysis([
    scored(2501, harm, 0.75), scored(2544, perc, 0.99),
  ], 120, 0, 7000), { difficulty: 'NORMAL', grid_tolerance: 'loose', hold_percent: 0 });
  expect(result.notes.map(note => note.tick)).toEqual([4800]);
});

it('follows the local beat grid after an off-grid tempo change', () => {
  const tempo = new BpmMap([{ tick: 0, bpm: 100 }, { tick: 120, bpm: 120 }]);
  const ticks = Array.from({ length: 14 }, (_, i) => 3960 + i * 1920);
  const source = makeAnalysis(ticks.map(tick => scored(tempo.tickToMs(tick))), 100, 0, 18000);
  const result = generateChart(source, { difficulty: 'HARD', bpm_map: tempo.toList(), hold_percent: 0 });
  expect([...new Set(result.notes.map(note => note.tick))]).toEqual(ticks);
  expect(result.chart.timing.grid_map).toEqual([{ tick: 0, division: 16 }, { tick: 120, division: 16 }]);
  expect(result.stats.drop_reasons?.extra_chord_notes).toBeGreaterThan(0);
});

it('uses chord accents consistently within a phrase of comparable sounds', () => {
  const phrase = Array.from({ length: 6 }, (_, i) => scored(2000 + i * 1000, perc, i >= 2 ? 0.96 : 0.8));
  const accents = Array.from({ length: 15 }, (_, i) => scored(8000 + i * 1000, harm, 0.92));
  const result = generateChart(makeAnalysis([...phrase, ...accents], 120, 0, 25000), {
    difficulty: 'HARD', hold_percent: 0,
  });
  expect(result.notes.filter(note => note.tick === 7680)).toHaveLength(1);
  expect(result.stats.drop_reasons?.extra_chord_notes).toBeGreaterThan(0);
});

it('picks a strong low-band accent before an ordinary high-band accent', () => {
  const onsets = Array.from({ length: 25 }, (_, i) => scored(2000 + i * 1000, perc, 0.85));
  onsets[2] = { ...onsets[2]!, strength: 0.86, band: 'high' };
  const result = generateChart(makeAnalysis(onsets, 120, 0, 29000), {
    difficulty: 'HARD', hold_percent: 0,
  });
  expect(result.notes.filter(note => note.tick === 7680)).toHaveLength(1);
  expect(result.stats.drop_reasons?.extra_chord_notes).toBeGreaterThan(0);
});

it('uses sustained sound for holds and keeps an estimated zero as a tap', () => {
  const input = [scored(2000, perc, 0.99, 0), scored(4000, harm, 0.9, 880),
    ...Array.from({ length: 10 }, (_, i) => scored(6000 + 1000 * i))];
  const result = generateChart(makeAnalysis(input, 120, 0, 18000), { difficulty: 'HARD', four_key_simultaneous: 0 });
  expect(result.notes.filter(note => note.type === 'hold').map(note => [note.tick, note.length_tick])).toEqual([[7680, 1680]]);
  expect(result.validation.error_count).toBe(0);
});

it('keeps a phrase break clear when a preceding sustain would fill it', () => {
  const notes = [scored(6500, harm, 0.95, 1500), scored(7250), scored(8000), scored(8500),
    ...Array.from({ length: 9 }, (_, i) => scored(2000 + i * 500)),
    ...Array.from({ length: 7 }, (_, i) => scored(9000 + i * 500))];
  const result = generateChart(makeAnalysis(notes, 120, 0, 14000), {
    difficulty: 'NORMAL', density_scale: 1.5, four_key_simultaneous: 0,
  });
  const hold = result.notes.find(note => note.tick === 12480);
  expect(hold).toMatchObject({ type: 'hold', length_tick: 1440 });
  expect(result.notes.some(note => note.tick === 15360)).toBe(true);
});

it('limits NORMAL chronological placement to the tight eighth-note group', () => {
  const input = [2000, 2176.47, 3705.88, 3882.35, 5000].map(time_ms => ({
    time_ms, duration_ms: 50, strength: time_ms === 3882.35 ? 0.4 : 0.9, band: 'low' as const,
  }));
  // A loose 16th grid introduces a conflicting offbeat outside the tight eighth-note pair.
  input[2] = { ...input[2]!, time_ms: 3794.12, strength: 0.45 };
  input[3] = { ...input[3]!, time_ms: 3882.35, strength: 0.95 };
  const result = generateChart(makeAnalysis(input, 170, 0, 8000), {
    difficulty: 'NORMAL', grid_division: 16, density_scale: 1.5, hold_percent: 0,
  });
  const ticks = result.notes.map(note => note.tick);
  expect(ticks).toEqual(expect.arrayContaining([10560]));
  expect(ticks).not.toContain(10320);
});
describe('실제 분석 후보로 통합 생성', () => {
  it('6곡과 네 난이도에서 반복 결과가 같고 양손 규칙을 만족한다', () => {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { id: string; generated: { key: string }[] }[];
    let checked = 0;
    for (const m of manifest) {
      const analysis = JSON.parse(readFileSync(resolve(REF_DIR, `${m.id}_analysis.json`), 'utf8')) as AnalysisResult;
      for (const difficulty of ["EASY","NORMAL","HARD","GLIITCH"]) {
        const options:GenerateOptions={difficulty};
        const mine = generateChart(analysis, options);
        expect(mine.notes, difficulty).toEqual(generateChart(analysis, options).notes);
        expect(mine.notes.some(n => n.type === 'burst')).toBe(false);
        expect(mine.notes.length).toBeGreaterThan(0);
        expect(mine.validation.error_count).toBe(0);
        expect(mine.stats.hold).toBeGreaterThan(0);
        const left = mine.notes.filter(n=>Number(n.lane)<2).length / mine.notes.length;
        expect(left).toBeGreaterThanOrEqual(0.44);
        expect(left).toBeLessThanOrEqual(0.56);
        checked++;
      }
    }
    expect(checked).toBe(24);
  });
});

describe('난수(파이썬 random 과 같은 값)', () => {
  it('시드 19491: random() 과 randrange(2)', () => {
    const r = new PyRandom(19491);
    expect([r.random(), r.random(), r.random()]).toEqual([0.5860936864237715, 0.38454285122957865, 0.04284164841801841]);
    const r2 = new PyRandom(19491);
    expect(Array.from({ length: 12 }, () => r2.randrange(2))).toEqual([1, 0, 1, 0, 0, 0, 1, 1, 1, 0, 1, 1]);
    const r3 = new PyRandom(7);
    expect([r3.random(), r3.randrange(2), r3.random()]).toEqual([0.32383276483316237, 0, 0.3948234964231735]);
  });
});

it('생성 설정과 오류 안내', () => {
  expect(resolveOptions()).toMatchObject({difficulty:'NORMAL',key_mode:4,design_mode:'unified',grid_division:8});
  expect(() => resolveOptions({difficulty:'IMPOSSIBLE'})).toThrow('난이도');
  expect(() => resolveOptions({grid_tolerance:'wild'})).toThrow('박자 맞춤');
  expect(() => resolveOptions({rule_overrides:{nps:99}})).toThrow('규칙');
  expect(() => generateChart(null as unknown as AnalysisResult)).toThrow('분석');
});
it('노트 양·롱노트 양·동시 입력을 각각 조절한다', () => {
  const analysis = JSON.parse(readFileSync(resolve(REF_DIR,'s1_analysis.json'),'utf8'));
  const run = (opt:GenerateOptions) => generateChart(analysis,{difficulty:'HARD',...opt});
  const base = run({});
  expect(run({density_scale:0.5}).notes.length).toBeLessThan(base.notes.length);
  expect(run({hold_percent:0}).stats.hold).toBe(0);
  const solo = run({four_key_simultaneous:0}).notes;
  expect(new Set(solo.map(n=>n.tick)).size).toBe(solo.length);
  expect(new Set(base.notes.map(n=>n.tick)).size).toBeLessThan(base.notes.length);
  expect(run({rule_overrides:{nps:2}}).notes.length).toBeLessThan(base.notes.length);
});

it('varies the lane flow of a steady run after a faster fill without losing supported attacks', () => {
  const intro = [2000, 2125, 2250].map(time => scored(time));
  const steady = Array.from({ length: 56 }, (_, i) => scored(4000 + i * 250, i % 4 < 2 ? perc : harm));
  const input = makeAnalysis([...intro, ...steady], 120, 0, 20000);
  const options = { difficulty: 'GLIITCH', four_key_simultaneous: 0, hold_percent: 0 };
  const result = generateChart(input, options);
  const metrics = chartMetrics(result.chart);
  expect(result.notes.map(note => note.tick)).toEqual(input.candidates.map(candidate => candidate.time_ms * 960 / 500));
  expect(metrics.m13.value).toBeLessThan(0.4);
  expect(metrics.m14.value).toBeLessThan(0.85);
  expect(metrics.m15.value!.slice(2).reduce((sum, value) => sum + value, 0)).toBeLessThan(0.65);
  expect(result.validation.error_count).toBe(0);
  expect(result.validation.warning_count).toBe(0);
});

it('keeps every difficulty valid and repeatable after lane flow shaping', () => {
  const steady = Array.from({ length: 64 }, (_, i) => scored(2000 + i * 250, i % 4 < 2 ? perc : harm));
  const input = makeAnalysis(steady, 120, 0, 20000);
  for (const difficulty of ['EASY', 'NORMAL', 'HARD', 'GLIITCH']) {
    const options = { difficulty, four_key_simultaneous: 0, hold_percent: 0 };
    const first = generateChart(input, options);
    const second = generateChart(input, options);
    expect(second.notes).toEqual(first.notes);
    expect(first.notes.every(note => Number.isInteger(note.lane) && Number(note.lane) >= 0 && Number(note.lane) <= 3)).toBe(true);
    expect(first.validation.error_count).toBe(0);
    expect(chartMetrics(first.chart).m13.value ?? 0).toBeLessThan(0.4);
  }
});

it('keeps closely spaced, supported GLIITCH attacks on the default fine grid', () => {
  const candidates = [2031.25, 2109.375, 2187.5].map(time => ({ ...scored(time), strength: 0.28 }));
  const result = generateChart(makeAnalysis(candidates, 96, 0, 10000), {
    difficulty: 'GLIITCH', four_key_simultaneous: 0, hold_percent: 0,
  });
  expect(result.chart.timing.grid_map[0]?.division).toBe(32);
  expect(result.notes.map(note => note.tick)).toEqual([3120, 3240, 3360]);
  expect(result.validation).toMatchObject({ error_count: 0, warning_count: 0 });
});
