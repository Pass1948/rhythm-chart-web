import { primaryRole } from '../analysis/candidateEvidence.ts';
import { fourKeyHand, type ChartNote } from '../core/schema.ts';
import type { BpmMap } from '../core/timing.ts';
import { fourLaneCycle, GLIITCH_REPEAT_BEATS, isRepeatedSound } from './patterns.ts';
import { PyRandom } from './pyRandom.ts';
import { barStartAt } from './rules.ts';
import type { SnappedCandidate } from './types.ts';

const MOTIFS = {
  turn: [[0, 2, 1, 2, 0, 3, 1, 3], [1, 2, 0, 2, 1, 3, 0, 3]],
  handPair: [[0, 1, 2, 1, 0, 2, 3, 1], [1, 0, 2, 3, 2, 1, 0, 2], [1, 0, 1, 2, 3, 2, 1, 0], [0, 1, 3, 2, 1, 3, 2, 0]],
  roll: [[0, 2, 1, 3, 1, 2, 0, 2], [1, 2, 0, 3, 0, 2, 1, 2]],
  staircase: [[0, 1, 2, 3, 2, 1, 0, 1]],
  trill: [[1, 2, 1, 2, 0, 2, 0, 2], [0, 2, 0, 2, 1, 2, 1, 2]],
  miniJack: [[1, 1, 2, 3, 2, 0, 1, 2], [0, 0, 2, 1, 3, 2, 1, 2]],
  symmetric: [[1, 0, 3, 2, 1, 0, 2, 3]],
} as const;

type Family = keyof typeof MOTIFS;
const FAMILIES = Object.keys(MOTIFS) as Family[];
const HISTORY_NOTES = 20;

function motifMotion(family: Family) {
  if (family === 'trill' || family === 'miniJack') return 'repeat';
  if (family === 'roll' || family === 'staircase' || family === 'symmetric') return 'roll';
  return 'light';
}

function attackRole(candidate: SnappedCandidate) {
  return candidate.roles ? primaryRole(candidate.roles) : undefined;
}

function motifPreference(group: readonly ChartNote[], sounds: readonly SnappedCandidate[],
  resolution: number, difficulty: string, energy: number, lightBeat: boolean): Partial<Record<Family, number>> {
  const loudness = sounds.reduce((sum, c) => sum + c.strength, 0) / sounds.length;
  const roles = sounds.map(attackRole);
  const fast = group.slice(1).every((note, i) => note.tick - group[i]!.tick <= resolution / 2);
  const highDifficulty = difficulty === 'HARD' || difficulty === 'GLIITCH';
  const accents = sounds.filter(c => c.band === 'low' && c.strength >= 0.7).length;
  const scores: Partial<Record<Family, number>> = {
    turn: -0.2,
    handPair: fast && group.length > 1 ? 0.3 : -0.65,
    symmetric: accents >= 2 ? -0.5 : 0.7,
  };
  if (lightBeat) {
    scores.turn = -0.65;
    scores.handPair = -0.85;
    return scores;
  }
  if (difficulty === 'GLIITCH' && fast && group.length >= 4 && loudness >= 0.65 && energy >= 0.9 &&
      sounds.every(c => c.band === sounds[0]!.band)) scores.roll = -0.45;
  if (highDifficulty && fast && roles[0] && roles[0] !== 'perc' && roles.every(role => role === roles[0])) {
    scores.staircase = -0.9;
  }
  if (highDifficulty && fast && group.length >= 4) {
    const gap = group[1]!.tick - group[0]!.tick;
    const repeat = sounds.slice(2).every((c, i) => roles[i] && roles[i] === roles[i + 2] &&
      c.band === sounds[i]!.band && Math.abs(c.strength - sounds[i]!.strength) <= 0.2 &&
      group[i + 2]!.tick - group[i + 1]!.tick === gap);
    if (repeat) scores.trill = -0.85;
  }
  if (difficulty === 'GLIITCH' && group.length >= 3 && isRepeatedSound(sounds[0], sounds[1]) &&
      group[1]!.tick - group[0]!.tick === resolution / 2) scores.miniJack = -1.15;
  return scores;
}

function recentPatterns(lanes: readonly number[]) {
  const cycles = new Map<string, number>();
  const grams = new Set<string>();
  for (let end = 4; end <= lanes.length; end++) {
    const cycle = fourLaneCycle(lanes.slice(end - 4, end));
    if (cycle) cycles.set(cycle, (cycles.get(cycle) ?? 0) + 1);
    for (let size = 4; size <= Math.min(end, 8); size++) grams.add(lanes.slice(end - size, end).join(''));
  }
  return { cycles, grams };
}

/** Revoice single taps as short motifs around the already placed chords and holds. */
export function shapeLaneFlow(notes: readonly ChartNote[], map: BpmMap, difficulty: string,
  source: ReadonlyMap<number, SnappedCandidate>, fills: ReadonlyMap<number, readonly SnappedCandidate[]>,
  accept: (first: number, last: number) => boolean, weights?: ReadonlyMap<number, number>) {
  const uses = [0, 0, 0, 0];
  const recentFamilies: Family[] = [];
  let motionRun: { motion: ReturnType<typeof motifMotion>; start: number; end: number } | undefined;
  const highDifficulty = difficulty === 'HARD' || difficulty === 'GLIITCH';
  const shapeRepeats = difficulty === 'GLIITCH';
  const movementCosts = shapeRepeats ? [2.6, 0.18, 0.25, 0.54] : [2.6, 0, 0.45, 1.05];
  const barPressure = highDifficulty ? 0.4 : 0.85;
  const minRepeatGap = map.resolution * GLIITCH_REPEAT_BEATS;
  const seed = [...source.values()].reduce((sum, c) => Math.imul(sum ^ c.tick, 31) + Math.round(c.strength * 1000), 1);
  const random = new PyRandom(seed >>> 0);
  const singleTaps = notes.map((note, i) => note.type === 'tap' &&
    note.tick !== notes[i - 1]?.tick && note.tick !== notes[i + 1]?.tick);
  for (let start = 0; start < notes.length;) {
    const first = notes[start]!;
    if (!singleTaps[start]) {
      uses[Number(first.lane)]!++;
      start++;
      continue;
    }
    const fill = fills.get(first.tick);
    const bar = barStartAt(map, first.tick);
    const meter = map.entryAt(first.tick);
    const beat = Math.floor((first.tick - meter.tick) / map.resolution);
    const energy = weights?.get(first.tick) ?? 1;
    const lightPeriod = energy < 0.9 ? 2 : 6;
    const beatInPeriod = beat % lightPeriod;
    const lightBeat = highDifficulty && beatInPeriod === lightPeriod - 1;
    let end = start + 1;
    if (fill?.every(({ tick }, i) => singleTaps[start + i] && notes[start + i]?.tick === tick)) {
      end = start + fill.length;
    }
    else {
      const halfBar = map.resolution * meter.beats_per_bar * 2 / meter.beat_unit;
      const lightBoundary = highDifficulty ? meter.tick + (beat + (lightBeat ? 1 : lightPeriod - 1 - beatInPeriod)) *
        map.resolution : Infinity;
      const boundary = Math.min(lightBoundary, bar + (Math.floor((first.tick - bar) / halfBar) + 1) * halfBar,
        map.entries[map.indexByTick(first.tick) + 1]?.tick ?? Infinity);
      while (singleTaps[end] && end < start + 4 && notes[end]!.tick < boundary &&
          notes[end]!.tick - notes[end - 1]!.tick <= map.resolution && !fills.has(notes[end]!.tick)) end++;
    }
    const group = notes.slice(start, end);
    const last = group.at(-1)!;
    const original = group.map(note => Number(note.lane));
    const prefix = notes.slice(Math.max(0, start - HISTORY_NOTES), start);
    let lastChord = prefix.length - 1;
    while (lastChord >= 0 && prefix[lastChord]!.tick !== notes[start - prefix.length + lastChord - 1]?.tick) lastChord--;
    const preceding = prefix.slice(lastChord + 1).map(note => Number(note.lane));
    const { cycles, grams } = recentPatterns(preceding);
    const repeat = group.map((note, i) => {
      const previous = notes[start + i - 1];
      return shapeRepeats && previous && singleTaps[start + i - 1] && note.tick - previous.tick >= minRepeatGap &&
        note.tick - previous.tick <= map.resolution && isRepeatedSound(source.get(previous.tick), source.get(note.tick));
    });
    const handDifference = (lanes: readonly number[]) => lanes.reduce((sum, lane) => sum + (lane < 2 ? 1 : -1), 0);
    const barDifference = handDifference(prefix.filter(note => note.tick >= bar).map(note => Number(note.lane)));
    const withinBar = group.findIndex(note => barStartAt(map, note.tick) !== bar);
    const globalDifference = uses[0]! + uses[1]! - uses[2]! - uses[3]!;
    const score = (lanes: number[]) => {
      const sequence = [...preceding.slice(-12), ...lanes];
      const begin = sequence.length - lanes.length;
      const difference = handDifference(lanes);
      const barLanes = withinBar === -1 ? lanes : lanes.slice(0, withinBar);
      let cost = barPressure * Math.abs(barDifference + handDifference(barLanes)) +
        0.12 * Math.abs(globalDifference + difference);
      let alternations = 0;
      for (let i = 1; i < sequence.length; i++) {
        const prev = sequence[i - 1]!;
        const lane = sequence[i]!;
        const otherHand = fourKeyHand(prev) !== fourKeyHand(lane);
        if (otherHand) alternations++;
        if (i < begin) continue;
        const repeatsSound = lane === prev && repeat[i - begin];
        const delta = Math.abs(lane - prev);
        cost += (repeatsSound ? -2.6 : movementCosts[delta]!) + 0.025 * uses[lane]!;
        if (!otherHand && i >= 2 && fourKeyHand(sequence[i - 2]!) === fourKeyHand(lane)) cost += 1.7;
        if (i >= 3) {
          const cycle = fourLaneCycle(sequence.slice(i - 3, i + 1));
          if (cycle) cost += 0.75 + 0.3 * Math.min(5, cycles.get(cycle) ?? 0);
          for (let size = Math.min(8, i + 1); size >= 4; size--) {
            if (!grams.has(sequence.slice(i + 1 - size, i + 1).join(''))) continue;
            cost += (size - 3) * (highDifficulty ? 0.3 : 0.15);
            break;
          }
        }
      }
      // Recent phrases can lean toward one hand when the gaps permit it.
      return cost + 0.65 * Math.abs(alternations - 0.65 * (sequence.length - 1));
    };
    const sounds = group.map(note => source.get(note.tick)!);
    const preference = motifPreference(group, sounds, map.resolution, difficulty, energy, lightBeat);
    const choices: { lanes: number[]; family: Family; cost: number }[] = [];
    const seen = new Set<string>();
    const baselineCost = score(original) + 1.25;
    for (const family of FAMILIES) {
      const fit = preference[family];
      if (fit === undefined) continue;
      const motion = motifMotion(family);
      const holdsMotion = motion !== 'light' && motionRun?.motion === motion &&
        first.tick - motionRun.end <= map.resolution && last.tick - motionRun.start >= 1.5 * map.resolution;
      const fatigue = recentFamilies.filter(previous => previous === family).length * 0.85 + (holdsMotion ? 1.5 : 0);
      for (const motif of MOTIFS[family]) {
        // A fill longer than the motif keeps its own pattern instead of leaving lanes unset.
        if (motif.length < group.length) continue;
        for (const mirror of [false, true]) {
          const lanes = motif.slice(0, group.length).map(lane => mirror ? 3 - lane : lane);
          const motifCost = fit + fatigue + random.random() * 0.18;
          const add = (variant: number[]) => {
            const cost = score(variant) + motifCost;
            if (cost <= baselineCost) choices.push({ lanes: variant, family, cost });
          };
          add(lanes);
          for (let i = 0; i < lanes.length; i++) {
            if (!repeat[i]) continue;
            const previous = i ? lanes[i - 1]! : Number(notes[start - 1]!.lane);
            const pair = [...lanes];
            pair[i] = previous;
            add(pair);
            if (repeat[i + 1]) {
              const triple = [...pair];
              triple[i + 1] = previous;
              add(triple);
            }
          }
        }
      }
    }
    const boundary = notes.slice(Math.max(0, start - 3), start).map((note, i, left) =>
      singleTaps[start - left.length + i] ? Number(note.lane) : -1);
    const setLanes = (lanes: readonly number[]) => group.forEach((note, i) => { note.lane = lanes[i]!; });
    const chosen = choices.sort((a, b) => a.cost - b.cost).find(({ lanes }) => {
      const key = lanes.join('');
      if (seen.has(key)) return false;
      seen.add(key);
      const sequence = [...boundary, ...lanes];
      if (shapeRepeats && sequence.some((lane, i) => i >= 3 && i >= boundary.length &&
          sequence.slice(i - 3, i).every(previous => previous === lane))) return false;
      setLanes(lanes);
      return accept(first.tick, last.tick);
    });
    if (!chosen) setLanes(original);
    else if (group.length >= 3) {
      recentFamilies.push(chosen.family);
      if (recentFamilies.length > 2) recentFamilies.shift();
      const motion = motifMotion(chosen.family);
      const continues = motionRun?.motion === motion && first.tick - motionRun.end <= map.resolution;
      motionRun = { motion, start: continues ? motionRun!.start : first.tick, end: last.tick };
    }
    for (const note of group) uses[Number(note.lane)]!++;
    start = end;
  }
}
