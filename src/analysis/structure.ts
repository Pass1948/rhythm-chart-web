import { FPS } from './detect.ts';
import { median, throwIfAborted } from './dsp.ts';
import type { AnalysisStructure, Candidate } from './types.ts';

const MIN_SECTION_BEATS = 8;
const BOUNDARY_CONTEXT = 8;
const NOVELTY_THRESHOLD = 0.24;
const REPEAT_DISTANCE = 0.095;

export interface StructureBeat {
  startMs: number;
  endMs?: number;
  chroma: number[];
  bands: number[];
  onsets: number[];
  energy: number;
}

function unitSum(values: number[]): number[] {
  const sum = values.reduce((a, b) => a + b, 0);
  return sum ? values.map(value => value / sum) : values;
}

/** Reuse the common FFT band envelopes and harmonic chroma rather than analyzing the audio twice. */
export function measureStructureBeats(
  beatTimes: readonly number[], durationMs: number, envelopesDb: readonly Float32Array[],
  candidates: readonly Candidate[], chroma?: { values: Float32Array; frameMs: number },
): StructureBeat[] {
  const starts = beatTimes.filter((time, i) => time >= 0 && time < durationMs &&
    (i === 0 || time > beatTimes[i - 1]!));
  const recent = starts.slice(-9);
  const interval = recent.length > 1 ? median(recent.slice(1).map((time, i) => time - recent[i]!)) : 0;
  const terminal = (starts.at(-1) ?? 0) + interval;
  const measured = interval > 0 && durationMs < terminal - Math.min(35, 0.08 * interval) ? starts.length - 1 : starts.length;
  const sorted = [...candidates].sort((a, b) => a.time_ms - b.time_ms);
  let onsetIndex = 0;
  return starts.slice(0, measured).map((startMs, i) => {
    const end = starts[i + 1] ?? (interval ? Math.min(durationMs, terminal) : durationMs);
    const bands = [0, 0, 0];
    const pitches = new Array<number>(12).fill(0);
    const onsets = [0, 0, 0, 0];
    let frames = 0;
    const endFrame = Math.min(envelopesDb[0]!.length, Math.ceil(end * FPS / 1000));
    for (let frame = Math.ceil(startMs * FPS / 1000); frame < endFrame; frame += 4) {
      let amplitude = 0;
      for (let b = 0; b < bands.length; b++) {
        const value = Math.max(0, 10 ** (envelopesDb[b]![frame]! / 20) - 1e-5);
        bands[b]! += value;
        amplitude += value;
      }
      if (chroma) {
        const row = Math.min(chroma.values.length / 12 - 1,
          Math.floor(frame * 1000 / FPS / chroma.frameMs)) * 12;
        for (let p = 0; p < pitches.length; p++) pitches[p]! += amplitude * chroma.values[row + p]!;
      }
      frames++;
    }
    while (onsetIndex < sorted.length && sorted[onsetIndex]!.time_ms < end) {
      const onset = sorted[onsetIndex++]!;
      if (onset.time_ms < startMs) continue;
      const part = Math.min(3, Math.floor(4 * (onset.time_ms - startMs) / (end - startMs)));
      onsets[part]! += onset.strength;
    }
    const energy = bands.reduce((sum, band) => sum + band, 0) / Math.max(1, frames);
    return { startMs, endMs: end, chroma: unitSum(pitches), bands: unitSum(bands), onsets, energy };
  });
}

function meanBeat(beats: readonly StructureBeat[], start: number, end: number): StructureBeat {
  const out = { startMs: beats[start]!.startMs, chroma: new Array<number>(12).fill(0),
    bands: [0, 0, 0], onsets: [0, 0, 0, 0], energy: 0 };
  const count = end - start;
  for (let i = start; i < end; i++) {
    const beat = beats[i]!;
    for (const key of ['chroma', 'bands', 'onsets'] as const) {
      for (let j = 0; j < out[key].length; j++) out[key][j]! += beat[key][j]! / count;
    }
    out.energy += beat.energy / count;
  }
  return out;
}

function cosineDistance(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    aa += a[i]! ** 2;
    bb += b[i]! ** 2;
  }
  if (!aa || !bb) return aa === bb ? 0 : 1;
  return 1 - Math.min(1, dot / Math.sqrt(aa * bb));
}

function distance(a: StructureBeat, b: StructureBeat, noise: number): number {
  const amplitude = Math.min(1, Math.abs(Math.log2((a.energy + noise) / (b.energy + noise))) / 2);
  const onsetA = a.onsets[0]! + a.onsets[1]! + a.onsets[2]! + a.onsets[3]!;
  const onsetB = b.onsets[0]! + b.onsets[1]! + b.onsets[2]! + b.onsets[3]!;
  const density = Math.abs(onsetA - onsetB) / Math.max(0.5, onsetA, onsetB);
  return 0.37 * cosineDistance(a.chroma, b.chroma) + 0.13 * cosineDistance(a.bands, b.bands) +
    0.28 * amplitude + 0.12 * density + 0.10 * cosineDistance(a.onsets, b.onsets);
}

/** Novelty from neighboring beat groups, followed by nonoverlapping phrase matching. */
export function detectStructure(beats: readonly StructureBeat[], duration: number, signal?: AbortSignal): AnalysisStructure {
  if (!beats.length || duration <= 0) return { sections: [], repeats: [] };
  const energy = meanBeat(beats, 0, beats.length).energy;
  const noise = Math.max(1e-8, energy * 0.015);
  const changes: { index: number; novelty: number }[] = [];
  for (let i = MIN_SECTION_BEATS; i <= beats.length - MIN_SECTION_BEATS; i++) {
    const before = meanBeat(beats, i - BOUNDARY_CONTEXT, i);
    const after = meanBeat(beats, i, i + BOUNDARY_CONTEXT);
    const nearBefore = meanBeat(beats, i - 2, i);
    const nearAfter = meanBeat(beats, i, i + 2);
    const novelty = 0.75 * distance(before, after, noise) + 0.25 * distance(nearBefore, nearAfter, noise);
    if (novelty >= NOVELTY_THRESHOLD) changes.push({ index: i, novelty });
  }
  const breaks = [0, beats.length];
  for (const { index } of changes.sort((a, b) => b.novelty - a.novelty || a.index - b.index)) {
    if (breaks.every(boundary => Math.abs(boundary - index) >= MIN_SECTION_BEATS)) breaks.push(index);
  }
  breaks.sort((a, b) => a - b);
  const timeAt = (index: number) => beats[index]?.startMs ?? beats.at(-1)?.endMs ?? duration;
  const sections = breaks.slice(0, -1).map((start, i) => {
    const end = breaks[i + 1]!;
    const level = meanBeat(beats, start, end).energy;
    return { start_ms: i ? timeAt(start) : 0, end_ms: end === beats.length ? duration : timeAt(end),
      energy: level / (energy || 1) };
  });
  const byLength = new Map<number, Set<number>>();
  for (const length of [8, 16]) {
    // The beat tracker has no downbeat label. Search each possible phase.
    byLength.set(length, new Set(Array.from({ length: Math.max(0, beats.length - length + 1) }, (_, i) => i)));
  }
  for (const [i, start] of breaks.slice(0, -1).entries()) {
    const length = breaks[i + 1]! - start;
    if (length < MIN_SECTION_BEATS || length > 32) continue;
    const anchors = byLength.get(length) ?? new Set<number>();
    anchors.add(start);
    byLength.set(length, anchors);
  }
  const repeats: AnalysisStructure['repeats'] = [];
  const occupied = new Uint8Array(beats.length);
  const detectedStarts = new Set(breaks);
  for (const [length, anchors] of [...byLength].sort(([a], [b]) => b - a)) {
    const windows = [...anchors].sort((a, b) => a - b).flatMap(start => {
      const means: StructureBeat[] = [];
      for (let j = start; j < start + length; j += 4) means.push(meanBeat(beats, j, Math.min(j + 4, start + length)));
      let changedBeats = 0;
      for (let i = start + 4; i < start + length && changedBeats < 2; i++) {
        if (distance(beats[i - 4]!, beats[i]!, noise) >= 0.2) changedBeats++;
      }
      const varied = changedBeats >= 2 || means.some((beat, i) => i > 0 && distance(means[0]!, beat, noise) >= 0.09);
      return varied ? [{ start, mean: meanBeat(beats, start, start + length) }] : [];
    });
    const appearances = new Map<number, number>();
    for (const [i, target] of windows.entries()) {
      if (i % 32 === 0) throwIfAborted(signal);
      if (occupied.subarray(target.start, target.start + length).some(Boolean)) continue;
      for (let j = 0; j < i; j++) {
        const source = windows[j]!;
        if (source.start + length > target.start) break;
        if ((target.start - source.start) % 4 !== 0 &&
            !(detectedStarts.has(source.start) && detectedStarts.has(target.start))) continue;
        if (occupied.subarray(source.start, source.start + length).some(Boolean) ||
            distance(source.mean, target.mean, noise) > REPEAT_DISTANCE) continue;
        let sum = 0;
        for (let k = 0; k < length && sum <= length * REPEAT_DISTANCE; k++) {
          sum += distance(beats[source.start + k]!, beats[target.start + k]!, noise);
        }
        if (sum > length * REPEAT_DISTANCE) continue;
        const occurrence = (appearances.get(source.start) ?? 1) + 1;
        appearances.set(source.start, occurrence);
        occupied.fill(1, target.start, target.start + length);
        repeats.push({ start_ms: timeAt(target.start), end_ms: timeAt(target.start + length),
          source_start_ms: timeAt(source.start), source_end_ms: timeAt(source.start + length),
          occurrence, similarity: 1 - sum / length });
        break;
      }
    }
  }
  return { sections, repeats: repeats.sort((a, b) => a.start_ms - b.start_ms) };
}
