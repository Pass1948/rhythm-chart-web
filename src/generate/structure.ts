import type { AnalysisStructure } from '../analysis/types.ts';
import type { ChartNote, Section } from '../core/schema.ts';
import type { BpmMap } from '../core/timing.ts';
import { barStartAt } from './rules.ts';
import { ONSET_STRENGTH, ONSET_WINDOW_MS, TIME_EPSILON_MS } from './evidence.ts';
import type { SnappedCandidate } from './types.ts';

export interface RepeatSpan {
  start: number;
  end: number;
  source: number;
  occurrence: number;
  similarity?: number;
}

// The detector accepts similarities from 0.905. Vary the less similar repeats on higher difficulties.
export const CLOSE_REPEAT_SIMILARITY = 0.925;

export function projectStructure(structure: AnalysisStructure, map: BpmMap, offset: number) {
  const sections = structure.sections.filter(section => Number.isFinite(section.energy) && section.energy >= 0 &&
    Number.isFinite(section.start_ms) && Number.isFinite(section.end_ms) && section.end_ms > section.start_ms);
  const markers = new Map<number, Section>();
  if (sections.length > 1) {
    for (const [i, section] of sections.entries()) {
      const tick = Math.max(0, map.msToTickInt(section.start_ms - offset));
      markers.set(tick, { tick, name: `구간 ${i + 1}`, kind: 'structure' });
    }
  }
  const pulseTick = (time: number): number | undefined => {
    const tick = map.msToTick(time - offset);
    const entry = map.entryAt(tick);
    const rounded = entry.tick + Math.round((tick - entry.tick) / map.resolution) * map.resolution;
    const tolerance = Math.min(110, (60_000 / entry.bpm) / 4);
    if (rounded >= 0 && Math.abs(map.tickToMs(rounded) + offset - time) <= tolerance) return rounded;
    return undefined;
  };
  const repeats: RepeatSpan[] = [];
  for (const repeat of structure.repeats) {
    const start = pulseTick(repeat.start_ms);
    const end = pulseTick(repeat.end_ms);
    const source = pulseTick(repeat.source_start_ms);
    const sourceEnd = pulseTick(repeat.source_end_ms);
    if (start === undefined || end === undefined || source === undefined || sourceEnd === undefined ||
        sourceEnd > start || end - start !== sourceEnd - source || end <= start ||
        repeats.some(known => known.start < end && start < known.end)) continue;
    repeats.push({ start, end, source, occurrence: repeat.occurrence, similarity: repeat.similarity });
    markers.set(start, { tick: start, name: `반복 ${repeat.occurrence}회차`, kind: 'repeat' });
  }
  repeats.sort((a, b) => a.start - b.start);
  const energyAtMs = (time: number) => {
    const energy = sections.length > 1 ? sections.find(row => row.start_ms <= time && time < row.end_ms)?.energy : undefined;
    return energy === undefined ? 1 : Math.min(1.45, Math.max(0.6, Math.sqrt(energy)));
  };
  return { sections, markers: [...markers.values()].sort((a, b) => a.tick - b.tick), repeats, energyAtMs };
}

/** A repeated head needs a supported onset. Keep each target bar below its original budget. */
export function reuseRhythms(
  selected: SnappedCandidate[], available: ReadonlyMap<number, SnappedCandidate>, map: BpmMap,
  repeats: readonly RepeatSpan[], rangeStart: number, rangeEnd: number,
): { candidates: SnappedCandidate[]; reused: RepeatSpan[] } {
  let candidates = selected;
  const reused: RepeatSpan[] = [];
  for (const span of repeats) {
    const delta = span.start - span.source;
    // A chart range can clip the original phrase (for example the song's protected intro).
    const start = Math.max(span.start, rangeStart + delta);
    const end = Math.min(span.end, rangeEnd);
    if (end - start < 0.65 * (span.end - span.start)) continue;
    const source = start - delta;
    const motif = candidates.filter(c => c.tick >= source && c.tick < end - delta);
    if (motif.length < 4) continue;
    const original = candidates.filter(c => c.tick >= start && c.tick < end);
    const slots = new Map<number, number>();
    for (const c of original) {
      const bar = barStartAt(map, c.tick);
      slots.set(bar, (slots.get(bar) ?? 0) + 1);
    }
    const barBudgets = new Map(slots);
    const supported: SnappedCandidate[] = [];
    for (const note of motif) {
      const c = available.get(note.tick + delta);
      if (!c || c.strength < ONSET_STRENGTH || c.err_ms > ONSET_WINDOW_MS + TIME_EPSILON_MS) continue;
      const bar = barStartAt(map, c.tick);
      const remaining = slots.get(bar) ?? 0;
      if (!remaining) continue;
      slots.set(bar, remaining - 1);
      supported.push(c);
    }
    if (supported.length < 0.8 * Math.max(motif.length, original.length)) continue;
    // Do not empty one bar while matching the other bars in the phrase.
    const copiedTicks = new Set(supported.map(c => c.tick));
    for (const c of original) {
      const bar = barStartAt(map, c.tick);
      const remaining = slots.get(bar)!;
      const budget = barBudgets.get(bar)!;
      if (!copiedTicks.has(c.tick) && remaining > budget - Math.ceil(0.8 * budget)) {
        slots.set(bar, remaining - 1);
        supported.push(c);
      }
    }
    candidates = [...candidates.filter(c => c.tick < start || c.tick >= end), ...supported]
      .sort((a, b) => a.tick - b.tick);
    reused.push({ ...span, source, start, end });
  }
  return { candidates, reused };
}

/** Change a phrase as a unit. Keep the proven original lanes if any input rule would fail. */
export function reuseRepeatLanes(
  notes: ChartNote[], spans: readonly RepeatSpan[], difficulty: string, allowed: (notes: ChartNote[]) => boolean,
): { reused: number; mirrored: number; targetOnlyMirrors: number } {
  const byTick = new Map<number, ChartNote[]>();
  for (const note of notes) {
    const group = byTick.get(note.tick) ?? [];
    group.push(note);
    byTick.set(note.tick, group);
  }
  const sorted = (notesAtTick: ChartNote[]) => [...notesAtTick]
    .sort((a, b) => a.type.localeCompare(b.type) || Number(a.lane) - Number(b.lane));
  type LaneChange = { note: ChartNote; lane: ChartNote['lane']; replacement: number };
  const tryLanes = (changes: LaneChange[]) => {
    for (const { note, replacement } of changes) note.lane = replacement;
    if (!changes.length || allowed(notes)) return true;
    for (const { note, lane } of changes) note.lane = lane;
    return false;
  };
  let reused = 0;
  let mirrored = 0;
  let targetOnlyMirrors = 0;
  for (const { source, start, end, occurrence, similarity } of spans) {
    const delta = start - source;
    const vary = (difficulty === 'HARD' || difficulty === 'GLIITCH') && (similarity === undefined
      ? occurrence >= 3 && occurrence % 2 === 1 : similarity < CLOSE_REPEAT_SIMILARITY);
    const changes: LaneChange[] = [];
    const mirroredSource: LaneChange[] = [];
    const swappedSource: LaneChange[] = [];
    const ownMirror: LaneChange[] = [];
    let mapped = 0;
    let heads = 0;
    for (const [tick, target] of byTick) {
      if (tick < start || tick >= end) continue;
      heads += target.length;
      if (vary) {
        for (const note of target) {
          if (typeof note.lane === 'number') ownMirror.push({ note, lane: note.lane, replacement: 3 - note.lane });
        }
      }
      const origin = byTick.get(tick - delta);
      if (!origin || origin.length !== target.length) continue;
      const a = sorted(origin);
      const b = sorted(target);
      if (a.some((note, i) => note.type !== b[i]!.type || typeof note.lane !== 'number')) continue;
      mapped += b.length;
      for (const [i, note] of b.entries()) {
        const lane = Number(a[i]!.lane);
        if (note.lane !== lane) changes.push({ note, lane: note.lane, replacement: lane });
        if (vary) {
          if (note.lane !== 3 - lane) mirroredSource.push({ note, lane: note.lane, replacement: 3 - lane });
          if (note.lane !== (lane ^ 1)) swappedSource.push({ note, lane: note.lane, replacement: lane ^ 1 });
        }
      }
    }
    if (!heads) continue;
    // If exact source lanes do not fit neighboring input, the target's own mirrored layout can still fit.
    if (mapped >= 0.8 * heads) {
      if (vary && tryLanes(mirroredSource)) {
        if (mirroredSource.length) { reused++; mirrored++; }
        continue;
      }
      if (vary && tryLanes(swappedSource)) {
        if (swappedSource.length) reused++;
        continue;
      }
      if (tryLanes(changes)) {
        if (changes.length) reused++;
        continue;
      }
    }
    if (ownMirror.length && tryLanes(ownMirror)) {
      mirrored++;
      targetOnlyMirrors++;
    }
  }
  return { reused, mirrored, targetOnlyMirrors };
}
