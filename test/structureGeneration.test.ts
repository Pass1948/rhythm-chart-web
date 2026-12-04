import { describe, expect, it } from 'vitest';
import type { AnalysisStructure, Candidate } from '../src/analysis/types.ts';
import { generateChart } from '../src/generate/index.ts';
import { reuseRepeatLanes } from '../src/generate/structure.ts';
import { makeNote } from '../src/core/schema.ts';
import { makeAnalysis } from './synth04e.ts';

function onset(time_ms: number, strength = 0.8): Candidate {
  return { time_ms, strength, band: 'low', duration_ms: 55, sustain_ms_role: 55, roles: { perc: 1, harm: 0, vocal: 0 } };
}

const options = { difficulty: 'HARD', hold_percent: 0, four_key_simultaneous: 0 };
const repeats: AnalysisStructure = {
  sections: [{ start_ms: 0, end_ms: 22_000, energy: 1 }],
  repeats: [
    { source_start_ms: 2000, source_end_ms: 6000, start_ms: 8000, end_ms: 12_000, occurrence: 2, similarity: 0.98 },
    { source_start_ms: 2000, source_end_ms: 6000, start_ms: 14_000, end_ms: 18_000, occurrence: 3, similarity: 0.915 },
  ],
};

function motifFixture(extra: Candidate[], omit?: number) {
  const heads = Array.from({ length: 8 }, (_, i) => 2000 + 500 * i);
  return makeAnalysis([...heads.flatMap(time => [time, time + 6000, time + 12_000])
    .filter(time => time !== omit).map(time => onset(time)), ...extra], 120, 0, 22_000);
}

describe('music structure in generation', () => {
  it('copies a close musical repeat and mirrors a changed HARD appearance', () => {
    const source = motifFixture([onset(8250, 0.95)]);
    expect(generateChart(source, options).notes.some(note => note.tick === 15_840)).toBe(true);
    const result = generateChart({ ...source, structure: repeats }, options);
    const pattern = (start: number) => result.notes
      .filter(note => note.tick >= start && note.tick < start + 7680)
      .map(note => [note.tick - start, Number(note.lane)]);
    const first = pattern(3840);
    expect(first).toHaveLength(8);
    expect(pattern(15_360)).toEqual(first);
    expect(pattern(26_880)).toEqual(first.map(([tick, lane]) => [tick, 3 - lane!]));
    expect(result.validation).toMatchObject({ error_count: 0, warning_count: 0 });
  });

  it('keeps the original motif on the third appearance when the music still matches', () => {
    const source = motifFixture([]);
    const structure = { ...repeats, repeats: repeats.repeats.map(repeat => ({ ...repeat, similarity: 0.98 })) };
    const { notes, stats } = generateChart({ ...source, structure }, options);
    const lanes = (start: number) => notes.filter(note => note.tick >= start && note.tick < start + 7680)
      .map(note => note.lane);
    expect(lanes(26_880)).toEqual(lanes(3840));
    expect(stats.structure?.mirrored_repeats).toBe(0);
  });

  it('can swap lanes within the same hands when a varied repeat cannot be mirrored', () => {
    const lanes = [0, 2, 1, 3] as const;
    const notes = [
      ...lanes.map((lane, i) => makeNote(i + 1, 'tap', lane, i * 480)),
      ...lanes.map((lane, i) => makeNote(i + 5, 'tap', lane, 3840 + i * 480)),
    ];
    const stats = reuseRepeatLanes(notes, [{ source: 0, start: 3840, end: 5760, occurrence: 2, similarity: 0.915 }],
      'HARD', proposed => proposed[4]!.lane !== 3);
    expect(notes.slice(4).map(note => note.lane)).toEqual([1, 3, 0, 2]);
    expect(stats).toMatchObject({ reused: 1, mirrored: 0 });
  });

  it('does not copy a head onto an unsupported position in a repeated section', () => {
    const source = motifFixture([onset(8750, 0.95)], 8500);
    const result = generateChart({ ...source, structure: repeats }, options);
    expect(result.stats.structure?.rhythms_reused).toBeGreaterThan(0);
    expect(result.notes.some(note => note.tick === 16_320)).toBe(false);
  });

  it('preserves the target prefix when the original phrase starts before the generation range', () => {
    const candidates = Array.from({ length: 16 }, (_, i) => i * 500)
      .flatMap(time => [onset(time), onset(time + 8000)]);
    const source = makeAnalysis([...candidates, onset(10_750, 0.95)], 120, 0, 19_000);
    const structure = { sections: [{ start_ms: 0, end_ms: 19_000, energy: 1 }], repeats: [
      { source_start_ms: 0, source_end_ms: 8000, start_ms: 8000, end_ms: 16_000, occurrence: 2, similarity: 0.98 },
    ] };
    const result = generateChart({ ...source, structure }, options);
    expect(result.stats.structure?.rhythms_reused).toBe(1);
    expect(result.notes.some(note => note.tick === 16_320)).toBe(true);
    expect(result.notes.some(note => note.tick === 20_640)).toBe(false);
  });

  it('uses section energy to differentiate budgets for equally busy onset patterns', () => {
    const candidates = Array.from({ length: 28 }, (_, i) => 2000 + 250 * i)
      .flatMap(time => [onset(time), onset(time + 8000)]);
    const source = makeAnalysis(candidates, 120, 0, 19_000);
    const unchanged = generateChart(source, { ...options, density_scale: 0.65 });
    const structure = { sections: [{ start_ms: 0, end_ms: 10_000, energy: 0.35 },
      { start_ms: 10_000, end_ms: 19_000, energy: 1.6 }], repeats: [] };
    const result = generateChart({ ...source, structure }, { ...options, density_scale: 0.65 });
    const countQuiet = (notes: typeof result.notes) => notes.filter(note => note.tick < 19_200).length;
    const countLoud = (notes: typeof result.notes) => notes.length - countQuiet(notes);
    expect(countQuiet(result.notes)).toBeLessThan(countQuiet(unchanged.notes));
    expect(countLoud(result.notes)).toBeGreaterThan(countLoud(unchanged.notes));
    expect(result.validation.error_count).toBe(0);
  });
});
