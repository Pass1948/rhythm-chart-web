import { expect, test } from 'vitest';
import type { Candidate } from '../src/analysis/types.ts';
import { makeNote, newChart } from '../src/core/schema.ts';
import type { ChartNote } from '../src/core/schema.ts';
import { chartMetrics } from '../src/generate/metrics.ts';
import { fourLaneCycle } from '../src/generate/patterns.ts';
import { makeAnalysis } from './synth04e.ts';

function chart(notes: ChartNote[], difficulty = 'HARD', duration = 0, offset = 0) {
  const data = newChart('', '', '', duration, offset);
  data.keyMode = data.lanes = 4;
  data.difficulties = [{ name: difficulty, level: 0, notes }];
  return data;
}

function onset(time_ms: number, strength = 1, duration_ms = 0, band: Candidate['band'] = 'low'): Candidate {
  return { time_ms, strength, duration_ms, band };
}

function analysis(candidates: Candidate[]) {
  return makeAnalysis(candidates, 120, 0, 0);
}

test('M1 matches only note heads to strong onsets within an inclusive 30 ms window', () => {
  const slide = {
    ...makeNote(2, 'hold', 1, 960, 1200),
    slide_points: [{ offset_tick: 600, lane: 2 as const, shape: 'slant' as const }],
  };
  const data = chart([makeNote(3, 'tap', 3, 2400), slide, makeNote(1, 'tap', 0, 0)], 'HARD', 3000, 100);
  const result = chartMetrics(data, analysis([
    onset(70, 0.5), onset(600, 0.49), onset(912.5), onset(1380.01),
  ]), { onsetStrengthThreshold: 0.5 });
  expect(result.m1).toEqual({ value: 1 / 3, details: {
    headCount: 3, matchedCount: 1, windowMs: 30, strengthThreshold: 0.5,
  } });
  expect(chartMetrics(data).m1).toMatchObject({ value: null, reason: 'analysis_missing' });
  expect(chartMetrics(data, analysis([])).m1).toMatchObject({ value: null, reason: 'no_candidates' });
  expect(chartMetrics(chart([]), analysis([onset(0)])).m1).toMatchObject({ value: null, reason: 'no_notes' });
});

test('candidate metrics use the editor audio timeline when the chart has a decoder delay', () => {
  const data = chart([
    makeNote(1, 'tap', 0, 0), makeNote(2, 'hold', 0, 3840, 960), makeNote(3, 'tap', 2, 3840),
  ], 'HARD', 6100, 100);
  data.song.decoder_delay_ms = 80;
  const result = chartMetrics(data, analysis([onset(100, 0.5), onset(2100, 0.9, 375), onset(4100, 0.2)]));
  expect(result.m1.value).toBe(1);
  expect(result.m2.details?.matchedHeadCount).toBe(3);
  expect(result.m5.details?.bars.map(bar => bar.onsetStrengthSum)).toEqual([0.5, 0.9, 0.2]);
  expect(result.m6.details?.supportedNoteIds).toEqual([2]);
  expect(result.m7.details?.chords[0]?.percentile).toBeCloseTo(5 / 6, 10);
  expect(result.m11.details?.peakBar).toBe(2);
  expect(result.m11.value?.energyRank).toBe(1);
});

test('M2 averages unweighted base-2 entropies by band, strength third, and beat position', () => {
  const slide = {
    ...makeNote(3, 'hold', 0, 1920, 960),
    slide_points: [{ offset_tick: 480, lane: 1 as const, shape: 'rect' as const }],
  };
  const result = chartMetrics(chart([
    makeNote(1, 'tap', 0, 0), makeNote(2, 'hold', 0, 960, 480), slide,
    makeNote(4, 'tap', 0, 2160), makeNote(5, 'tap', 2, 2880), makeNote(6, 'tap', 1, 3840),
    makeNote(7, 'tap', 1, 4800),
  ]), analysis([onset(0, 0.45), onset(490, 0.4), onset(530, 1, 0, 'high'),
    onset(1000, 0.5), onset(1125, 0.5), onset(1500, 0.8), onset(2000, 0.5, 0, 'high')]));
  expect(result.m2.value).toBeCloseTo(Math.log2(3) / 4, 10);
  expect(result.m2.details?.matchedHeadCount).toBe(6);
  expect(result.m2.details?.clusters.map(cluster => cluster.count)).toEqual([3, 1, 1, 1]);
  expect(chartMetrics(chart([makeNote(1, 'tap', 0, 0)]), analysis([onset(100)])).m2.reason).toBe('no_matches');
  expect(chartMetrics(chart([])).m2.reason).toBe('analysis_missing');
});

test('M3 compares each pair of similar nonempty bars for exact rhythm and lane agreement', () => {
  const data = chart([
    makeNote(1, 'tap', 0, 0), makeNote(2, 'tap', 2, 0), makeNote(3, 'tap', 1, 480),
    makeNote(4, 'tap', 2, 3840), makeNote(5, 'tap', 1, 3840), makeNote(6, 'tap', 3, 4560),
    makeNote(7, 'tap', 0, 7680), makeNote(8, 'tap', 2, 7680), makeNote(9, 'tap', 1, 8160),
    makeNote(10, 'tap', 0, 12480),
  ], 'HARD', 10000);
  const result = chartMetrics(data);
  expect(result.m3.details?.pairCount).toBe(3);
  expect(result.m3.value?.rhythmAgreement).toBeCloseTo(7 / 9, 10);
  expect(result.m3.value?.laneAgreement).toBeCloseTo(5 / 9, 10);
  expect(chartMetrics(chart([])).m3).toMatchObject({ value: null, reason: 'no_pairs' });
});

test('M5 computes Pearson correlation on aligned bar counts and onset sums, including empty bars', () => {
  const data = chart([makeNote(1, 'tap', 0, 0), makeNote(2, 'tap', 2, 7680),
    makeNote(3, 'tap', 1, 8160)], 'HARD', 6100, 100);
  const source = analysis([onset(90), onset(100, 0.5), onset(4100, 0.75), onset(4350, 0.25)]);
  const result = chartMetrics(data, source);
  expect(result.m5.value).toBeCloseTo(1, 10);
  expect(result.m5.details?.bars.map(bar => [bar.noteCount, bar.onsetStrengthSum])).toEqual([[1, 0.5], [0, 0], [2, 1]]);
  expect(chartMetrics(data, analysis([onset(100), onset(2100), onset(4100)])).m5.reason).toBe('zero_variance');
  expect(chartMetrics(data).m5.reason).toBe('analysis_missing');
});

test('M6 measures holds and slides across BPM changes and accepts exactly 70% duration', () => {
  const slide = {
    ...makeNote(1, 'hold', 0, 720, 720),
    slide_points: [{ offset_tick: 360, lane: 1 as const, shape: 'slant' as const }],
  };
  const data = chart([slide, makeNote(2, 'hold', 2, 1920, 480), makeNote(3, 'tap', 0, 2880)]);
  data.timing.bpm_map.push({ tick: 960, bpm: 60 });
  const result = chartMetrics(data, analysis([onset(375, 0.8, 150), onset(405, 0.1, 437.5),
    onset(625, 1, 625), onset(1500, 1, 349.9)]));
  expect(result.m6.value).toBe(0.5);
  expect(result.m6.details).toEqual({ holdCount: 2, supportedNoteIds: [1] });
  expect(chartMetrics(chart([makeNote(1, 'tap', 0, 0)]), analysis([onset(0)])).m6.reason).toBe('no_holds');
  expect(chartMetrics(data).m6.reason).toBe('analysis_missing');
});

test('M6 uses the component estimate when present and the legacy estimate otherwise', () => {
  const data = chart([makeNote(1, 'hold', 0, 0, 960), makeNote(2, 'hold', 2, 1920, 960)]);
  const source = analysis([{ ...onset(0, 1, 900), sustain_ms_role: 0 }, onset(1000, 1, 400)]);
  expect(chartMetrics(data, source).m6.details).toEqual({ holdCount: 2, supportedNoteIds: [2] });
});

test('M7 averages chord onset midrank percentiles and excludes legacy burst heads', () => {
  const data = chart([
    makeNote(1, 'tap', 0, 0), makeNote(2, 'tap', 2, 0),
    makeNote(3, 'tap', 0, 960), makeNote(4, 'tap', 2, 960),
    makeNote(5, 'tap', 0, 1920), makeNote(6, 'tap', 2, 1920),
    makeNote(7, 'burst', 'both', 2880, 480, 3), makeNote(8, 'tap', 1, 2880),
  ]);
  const result = chartMetrics(data, analysis([onset(0, 0.2), onset(25, 0.9), onset(500, 0.5), onset(1500, 0.5)]));
  expect(result.m7.value).toBe(0.6875);
  expect(result.m7.details?.chords.map(chord => [chord.tick, chord.percentile])).toEqual([
    [0, 0.875], [960, 0.5], [1920, null],
  ]);
  expect(chartMetrics(data, analysis([onset(1500)])).m7.reason).toBe('no_matches');
  expect(chartMetrics(chart([]), analysis([onset(0)])).m7.reason).toBe('no_chords');
  expect(chartMetrics(data).m7.reason).toBe('analysis_missing');
});

test('M8 uses start lanes and breaks imbalance runs at 0.6 and on empty bars', () => {
  const slide = {
    ...makeNote(1, 'hold', 0, 0, 1200),
    slide_points: [{ offset_tick: 600, lane: 3 as const, shape: 'slant' as const }],
  };
  const notes = [slide, ...[2, 3, 2, 3, 0].map((lane, i) => makeNote(2 + i, 'tap', lane, 3840 + i * 240)),
    makeNote(7, 'tap', 3, 7680), makeNote(8, 'tap', 2, 11520), makeNote(9, 'tap', 0, 19200)];
  const result = chartMetrics(chart(notes, 'HARD', 12000));
  expect(result.m8.value).toEqual({ maxImbalance: 1, longestRunAboveThreshold: 2 });
  expect(result.m8.details.bars.map(bar => bar.imbalance)).toEqual([1, 0.6, 1, 1, 0, 1]);
  expect(result.m8.details.bars[0]).toMatchObject({ left: 1, right: 0 });
  expect(chartMetrics(chart([])).m8.value).toEqual({ maxImbalance: 0, longestRunAboveThreshold: 0 });
});

test('M9 reuses the input-cap checker for active holds, slide transitions, and simultaneous heads', () => {
  const slide = {
    ...makeNote(1, 'hold', 0, 0, 2400),
    slide_points: [{ offset_tick: 960, lane: 1 as const, shape: 'slant' as const }],
  };
  const data = chart([slide, makeNote(2, 'hold', 3, 480, 1440), makeNote(3, 'tap', 2, 960),
    ...[0, 2, 3].map((lane, i) => makeNote(4 + i, 'tap', lane, 3840))], 'GLIITCH');
  expect(chartMetrics(data).m9.details.violations).toEqual([
    { kind: 'input_limit', code: 'too_many_held', noteIds: [2, 1, 3] },
    { kind: 'input_limit', code: 'too_many_at_once', noteIds: [4, 5, 6] },
  ]);
  expect(chartMetrics(data).m9.value).toBe(2);
});

test('M9 uses existing lane-gap and dense-run rest checks with the difficulty rules', () => {
  const jack = [makeNote(1, 'tap', 0, 0), makeNote(2, 'tap', 0, 240)];
  expect(chartMetrics(chart(jack, 'NORMAL')).m9.details.violations).toEqual([
    { kind: 'jack', code: 'R2', noteIds: [1, 2] },
  ]);
  expect(chartMetrics(chart(jack, 'GLIITCH')).m9.value).toBe(0);
  const run = Array.from({ length: 17 }, (_, i) => makeNote(i + 1, 'tap', [0, 2, 1, 3][i % 4]!, i * 240));
  expect(chartMetrics(chart(run, 'GLIITCH')).m9.details.violations).toEqual([
    { kind: 'rest', code: 'R4', noteIds: [16, 17] },
  ]);
});

test('M9 detects short phrase rests at four-bar boundaries and in long audio onset gaps', () => {
  const data = chart([makeNote(1, 'tap', 0, 3600), makeNote(2, 'tap', 2, 3840),
    makeNote(3, 'tap', 0, 15120), makeNote(4, 'tap', 2, 15360),
    makeNote(5, 'tap', 0, 30480), makeNote(6, 'tap', 2, 30960)], 'HARD', 17000);
  expect(chartMetrics(data).m9.details.violations).toEqual([
    { kind: 'rest', code: 'phrase_rest', noteIds: [3, 4], tick: 15360 },
  ]);
  expect(chartMetrics(data, analysis([onset(1500), onset(2500)])).m9.details.violations).toEqual([
    { kind: 'rest', code: 'phrase_rest', noteIds: [1, 2], tick: 3840 },
    { kind: 'rest', code: 'phrase_rest', noteIds: [3, 4], tick: 15360 },
  ]);
});

test('M9 counts each HARD trill exceeding 9 notes once and leaves exactly 9 unflagged', () => {
  const trill = (size: number, start: number, id: number) =>
    Array.from({ length: size }, (_, i) => makeNote(id + i, 'tap', i % 2 ? 2 : 0, start + i * 480));
  const data = chart([...trill(9, 0, 1), ...trill(10, 5760, 10)]);
  data.timing.bpm_map[0]!.bpm = 60;
  expect(chartMetrics(data).m9.details.violations).toEqual([
    { kind: 'trill', code: 'trill_limit', noteIds: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19], tick: 5760 },
  ]);
  expect(chartMetrics(chart([])).m9.value).toBe(0);
});

test('M10 uses exclusive coarsest grid bins and the timing-segment anchor', () => {
  const ticks = [0, 480, 320, 240, 120, 160, 1, 2881, 3001];
  const data = chart(ticks.map((tick, i) => makeNote(1 + i, 'tap', 0, tick)));
  data.timing.bpm_map.push({ tick: 2881, bpm: 180, beats_per_bar: 3 });
  expect(chartMetrics(data).m10).toEqual({
    value: { ratios: { 4: 2 / 9, 8: 1 / 9, 12: 1 / 9, 16: 1 / 9, 32: 2 / 9 }, offGridCount: 2 },
    details: { counts: { 4: 2, 8: 1, 12: 1, 16: 1, 32: 2 }, offGridNoteIds: [7, 6] },
  });
  expect(chartMetrics(chart([])).m10.value).toEqual({ ratios: { 4: 0, 8: 0, 12: 0, 16: 0, 32: 0 }, offGridCount: 0 });
});

test('M11 reports the earliest densest bar, the ratio to all-bar average, and tied energy rank', () => {
  const data = chart([makeNote(1, 'tap', 0, 0), makeNote(2, 'tap', 1, 960),
    makeNote(3, 'tap', 2, 3840), makeNote(4, 'tap', 3, 4800)], 'HARD', 8000);
  const result = chartMetrics(data, analysis([onset(0, 0.5), onset(2000, 0.5), onset(4000, 0.8)]));
  expect(result.m11.value).toEqual({ densityRatio: 2, energyRank: 2 });
  expect(result.m11.details).toMatchObject({ peakBar: 1, barCount: 4, peakNoteCount: 2, meanNoteCount: 1 });
  expect(chartMetrics(data).m11).toMatchObject({
    value: { densityRatio: 2, energyRank: null }, details: { energyRankReason: 'analysis_missing' },
  });
  expect(chartMetrics(chart([])).m11).toMatchObject({ value: null, reason: 'no_notes' });
});

test('bar windows respect the chart resolution and include the last candidate with unknown duration', () => {
  const data = chart([makeNote(1, 'tap', 0, 0), makeNote(2, 'tap', 2, 1920)]);
  data.timing.resolution = 480;
  const result = chartMetrics(data, analysis([onset(0, 0.4), onset(4000, 0.8)]));
  expect(result.m8.details.bars.map(bar => [bar.left, bar.right])).toEqual([[1, 0], [0, 1], [0, 0]]);
  expect(result.m5.details?.bars.map(bar => bar.onsetStrengthSum)).toEqual([0.4, 0, 0.8]);
  expect(result.m11.value).toEqual({ densityRatio: 1.5, energyRank: 2 });
});

test('M5 and M11 treat numerically equivalent decimal onset sums as equal', () => {
  const data = chart([makeNote(1, 'tap', 0, 0), makeNote(2, 'tap', 0, 480),
    makeNote(3, 'tap', 1, 3840)], 'HARD', 6000);
  const result = chartMetrics(data, analysis([
    onset(0, 0.3), onset(2000, 0.1), onset(2250, 0.2), onset(4000, 0.3),
  ]));
  expect(result.m5.reason).toBe('zero_variance');
  expect(result.m11.value?.energyRank).toBe(1);
});

test('selects one difficulty without mutating the chart or analysis', () => {
  const data = chart([makeNote(1, 'tap', 0, 0)], 'EASY');
  data.difficulties.push({ name: 'HARD', level: 0, notes: [
    makeNote(3, 'tap', 3, 960), makeNote(2, 'tap', 1, 0),
  ] });
  const source = analysis([onset(500), onset(0)]);
  const before = JSON.stringify([data, source]);
  expect(chartMetrics(data, source)).toMatchObject({ difficulty: 'EASY', noteCount: 1 });
  expect(chartMetrics(data, source, { difficulty: 'HARD' })).toMatchObject({ difficulty: 'HARD', noteCount: 2 });
  expect(() => chartMetrics(data, source, { difficulty: 'NORMAL' })).toThrow('Chart difficulty not found');
  expect(JSON.stringify([data, source])).toBe(before);
});

test('M12–M16 measure chronological single heads and group rotations of a four-lane cycle', () => {
  const lanes = [0, 2, 1, 3, 0, 2, 1] as const;
  const notes = lanes.map((lane, i) => makeNote(i + 1, i === 4 ? 'hold' : 'tap', lane, i * 480, 480));
  const result = chartMetrics(chart([
    makeNote(9, 'tap', 0, 3840), makeNote(8, 'tap', 2, 3840),
    makeNote(10, 'tap', 3, 4320), ...notes.reverse(),
  ]));
  expect(result.m12).toEqual({ value: 1, details: { windowCount: 4, permutationCount: 4 } });
  expect(result.m13).toEqual({ value: 1, details: { windowCount: 4, cycle: '0213', count: 4 } });
  expect(result.m14).toEqual({ value: 1, details: { transitionCount: 6, alternatingCount: 6,
    sameLaneCount: 0, sameHandOtherLaneCount: 0, longestSameHandRun: 1 } });
  expect(result.m15.details.counts).toEqual([0, 2, 3, 1]);
  expect(result.m16.details.counts.alternatingRoll).toBe(4);
  expect(result.m17.value).toEqual({ entropyBits: 2, topShares: { 1: 0.25, 4: 1, 10: 1 }, uniqueEightGramRatio: null });
});

test('M12–M16 account for stairs, trills, jacks and absent windows', () => {
  const patterns = [[0, 1, 2, 3], [0, 2, 0, 2], [1, 1, 2, 3]] as const;
  const data = chart(patterns.flatMap((lanes, group) => [
    ...lanes.map((lane, i) => makeNote(group * 6 + i + 1, 'tap', lane, group * 3840 + i * 480)),
    makeNote(group * 6 + 5, 'tap', 0, group * 3840 + 1920),
    makeNote(group * 6 + 6, 'tap', 2, group * 3840 + 1920),
  ]));
  const result = chartMetrics(data);
  expect(result.m12.value).toBe(1 / 3);
  expect(result.m13).toEqual({ value: 1 / 3, details: { windowCount: 3, cycle: '0123', count: 1 } });
  expect(result.m16.details.counts).toMatchObject({ staircase: 1, trill: 1, jack: 1 });
  const empty = chartMetrics(chart([]));
  expect([empty.m12.value, empty.m13.value, empty.m14.value, empty.m15.value, empty.m16.value])
    .toEqual([null, null, null, null, null]);
});

test('M17 counts distinct eight-note windows without joining runs across a chord', () => {
  const cycle = [0, 2, 1, 3] as const;
  const notes = Array.from({ length: 12 }, (_, i) => makeNote(i + 1, 'tap', cycle[i % 4]!, i * 480));
  const result = chartMetrics(chart([
    ...notes, makeNote(13, 'tap', 2, 5760), makeNote(14, 'tap', 3, 5760), makeNote(15, 'tap', 0, 6240),
  ]));
  expect(result.m17.details).toEqual({ windowCount: 9, eightGramCount: 5 });
  expect(result.m17.value?.uniqueEightGramRatio).toBe(4 / 5);
});

test('fourLaneCycle treats rotations of one direction as the same cycle', () => {
  expect([[0, 2, 1, 3], [2, 1, 3, 0], [1, 3, 0, 2], [3, 0, 2, 1]].map(fourLaneCycle)).toEqual(['0213', '0213', '0213', '0213']);
  expect(fourLaneCycle([3, 1, 2, 0])).toBe('0312');
  expect([fourLaneCycle([0, 1, 0, 2]), fourLaneCycle([0, 1, 2])]).toEqual([undefined, undefined]);
});
