import { describe, expect, it } from 'vitest';
import { analyzeAudio } from '../src/analysis/analyze.ts';
import { detectStructure, measureStructureBeats, type StructureBeat } from '../src/analysis/structure.ts';
import { makeSyntheticDrums } from './synth.ts';
import { addTone } from './synthModes.ts';

function section(start: number, key: number, energy: number): StructureBeat[] {
  return Array.from({ length: 8 }, (_, i) => ({
    startMs: (start + i) * 500,
    chroma: Array.from({ length: 12 }, (_, pitch) => Number(pitch === (key + (i < 4 ? 0 : 4)) % 12)),
    bands: key === 0 ? [0.6, 0.3, 0.1] : [0.2, 0.7, 0.1],
    onsets: i < 4 ? [0.8, 0, 0.6, 0] : [0.8, 0, 0, 0],
    energy,
  }));
}

describe('song structure', () => {
  it('finds a contrasting section and groups two later appearances of the same phrase', () => {
    const structure = detectStructure([
      ...section(0, 0, 1), ...section(8, 5, 0.32), ...section(16, 0, 1),
      ...section(24, 2, 0.35), ...section(32, 0, 1),
    ], 20_000);
    expect(structure.sections.map(row => row.start_ms)).toEqual(expect.arrayContaining([0, 4000, 8000, 12000, 16000]));
    expect(structure.sections.find(row => row.start_ms === 4000)!.energy).toBeLessThan(
      structure.sections.find(row => row.start_ms === 0)!.energy);
    expect(structure.repeats).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_start_ms: 0, start_ms: 8000, end_ms: 12000, occurrence: 2 }),
      expect.objectContaining({ source_start_ms: 0, start_ms: 16000, end_ms: 20000, occurrence: 3 }),
    ]));
  });

  it('does not identify an unchanging pulse as repeated song sections', () => {
    const pulse = section(0, 0, 1)[0]!;
    const beats = Array.from({ length: 28 }, (_, i) => ({ ...pulse, startMs: 500 * i }));
    expect(detectStructure(beats, 14_000)).toEqual({
      sections: [{ start_ms: 0, end_ms: 14_000, energy: 1 }], repeats: [],
    });
  });

  it('keeps a partial closing beat out of repeat windows while covering the full audio with sections', () => {
    const bands = Array.from({ length: 3 }, () => new Float32Array(500).fill(-10));
    const partial = measureStructureBeats([0, 500, 1000], 1170, bands, []);
    expect(partial.map(beat => beat.endMs)).toEqual([500, 1000]);
    expect(detectStructure(partial, 1170).sections.at(-1)?.end_ms).toBe(1170);
    const complete = measureStructureBeats([0, 500, 1000], 1560, bands, []);
    expect(complete.at(-1)?.endMs).toBe(1500);
  });

  it('matches a reordered pitch phrase that begins off the four-beat sampling phase', () => {
    const motif = [0, 2, 4, 5, 5, 4, 2, 0];
    const keys = [9, ...motif, 9, 9, 9, 10, ...motif];
    const beats = keys.map((key, i) => ({
      ...section(0, 0, 1)[0]!, startMs: i * 500,
      chroma: Array.from({ length: 12 }, (_, p) => Number(p === key)),
      ...(i === 0 ? { bands: [0, 0, 1], onsets: [0, 0, 0, 0], energy: 0.01 } : {}),
      ...(i === 12 ? { bands: [1, 0, 0], onsets: [0, 0, 5, 0], energy: 3 } : {}),
    }));
    expect(detectStructure(beats, keys.length * 500).repeats).toContainEqual(expect.objectContaining({
      source_start_ms: 500, start_ms: 6500, end_ms: 10500, similarity: 1,
    }));
  });

  it('records a loudness transition in real analysis output without replacing the note candidates', async () => {
    const { samples } = makeSyntheticDrums({ seconds: 25, bpm: 120, startMs: 300 });
    for (let start = 300; start < 24_000; start += 2000) {
      addTone(samples, start, start < 8300 || start >= 16300 ? 261.63 : 493.88, 1.7, 0.18);
    }
    for (let i = Math.round(8.3 * 22050); i < Math.round(16.3 * 22050); i++) samples[i]! *= 0.24;
    const result = await analyzeAudio(samples, {});
    expect(result.candidates.length).toBeGreaterThan(30);
    const sections = result.structure!.sections;
    expect(sections.some(row => Math.abs(row.start_ms - 8300) <= 850)).toBe(true);
    expect(sections.some(row => Math.abs(row.start_ms - 16300) <= 850)).toBe(true);
    expect(result.structure).toEqual(JSON.parse(JSON.stringify(result.structure)));
  });
});
