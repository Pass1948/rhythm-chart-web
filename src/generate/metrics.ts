import type { AnalysisResult, Candidate } from '../analysis/types.ts';
import { candidateSustainMs, primaryRole, roleSustainEndMs, SLIDE_CONTINUITY_MS } from '../analysis/candidateEvidence.ts';
import { chartKeyMode, fourKeyHand, noteEndTick, RESOLUTION, ticksPerBar } from '../core/schema.ts';
import type { ChartNote, ChartV2, Difficulty } from '../core/schema.ts';
import { BpmMap, chartMs } from '../core/timing.ts';
import { validateIssues } from '../core/validate.ts';
import { generationDifficultyKey } from './rules.ts';
import { fourLaneCycle, tapTrills } from './patterns.ts';
import { ONSET_STRENGTH, ONSET_WINDOW_MS, TIME_EPSILON_MS } from './evidence.ts';

export interface ChartMetricsOptions {
  /** Exact name of the difficulty to measure. Defaults to the first difficulty. */
  difficulty?: string;
  /** Minimum candidate strength for M1 (0–1). Defaults to 1/3. */
  onsetStrengthThreshold?: number;
}

type MissingReason = 'analysis_missing' | 'no_candidates';

type Metric<Value, Details> =
  | { value: Value; details: Details; reason?: never }
  | { value: null; details: Details | null; reason: MissingReason | 'no_notes' | 'no_matches' |
      'no_pairs' | 'zero_variance' | 'no_holds' | 'no_chords' };

const ENERGY_EPSILON = 1e-12;
type Head = { note: ChartNote; ms: number };

export type ChartMetricsResult = ReturnType<typeof chartMetrics>;

/** Diagnose one difficulty in a 4-key v2 chart using the chart's own timing. */
export function chartMetrics(chart: ChartV2, analysis?: AnalysisResult, opts: ChartMetricsOptions = {}) {
  if (chartKeyMode(chart) !== 4) throw new Error('Chart metrics require a 4-key chart.');
  const difficulty = opts.difficulty === undefined ? chart.difficulties[0] :
    chart.difficulties.find(entry => entry.name === opts.difficulty);
  if (!difficulty) throw new Error(`Chart difficulty not found: ${opts.difficulty ?? '(first difficulty)'}`);
  const notes = [...difficulty.notes].sort((a, b) => a.tick - b.tick || a.id - b.id);
  const map = new BpmMap(chart.timing.bpm_map, chart.timing.resolution ?? RESOLUTION);
  // Candidate times start at decoded sample zero. The editor's rebuildTiming and timeline
  // align note heads with those candidate markers using audio_offset_ms alone.
  const editorOffset = chart.song.audio_offset_ms ?? 0;
  const candidates = [...(analysis?.candidates ?? [])].sort((a, b) => a.time_ms - b.time_ms);
  const missing: MissingReason | undefined = !analysis ? 'analysis_missing' : candidates.length ? undefined : 'no_candidates';
  const threshold = opts.onsetStrengthThreshold ?? ONSET_STRENGTH;
  if (!(threshold >= 0 && threshold <= 1)) throw new RangeError('The onset strength threshold must be between 0 and 1.');
  const duration = chart.song.duration_ms || analysis?.info.duration_ms || 0;
  if (!(map.resolution > 0 && Number.isFinite(map.resolution) && Number.isFinite(editorOffset) && Number.isFinite(duration))) {
    throw new RangeError('Invalid chart resolution, offset, or audio duration.');
  }
  const heads = notes.map(note => ({ note, ms: chartMs(map, note.tick, editorOffset) }));
  const bars = measureBars(notes, candidates, map, editorOffset, duration);
  return {
    difficulty: difficulty.name,
    noteCount: notes.length,
    m1: onsetCoverage(heads, candidates, threshold, missing),
    m2: soundConsistency(heads, candidates, map, missing),
    m3: repeatedBars(bars, map.resolution),
    m5: intensityCorrelation(bars, missing),
    m6: holdSupport(heads, candidates, map, missing),
    m7: chordStrength(heads, candidates, missing),
    m8: handImbalance(bars),
    m9: ruleViolations(chart, difficulty, notes, bars, candidates, map, editorOffset),
    m10: gridDistribution(bars, map.resolution, notes.length),
    m11: densitySpike(bars, notes.length, missing),
    ...laneFlowMetrics(notes),
  };
}

function laneFlowMetrics(notes: readonly ChartNote[]) {
  const cycles = new Map<string, number>();
  const fourGrams = new Map<string, number>();
  const eightGrams = new Set<string>();
  const jumps = [0, 0, 0, 0];
  const patterns = { staircase: 0, trill: 0, jack: 0, alternatingRoll: 0, symmetric: 0, turn: 0, other: 0 };
  const history: number[] = [];
  let windowCount = 0;
  let eightGramCount = 0;
  let permutationCount = 0;
  let transitionCount = 0;
  let alternatingCount = 0;
  let handRun = 0;
  let longestSameHandRun = 0;
  for (const [i, { tick, lane }] of notes.entries()) {
    // Simultaneous and legacy burst heads have no single lane to put in a sequence.
    if (typeof lane !== 'number' || !Number.isInteger(lane) || lane < 0 || lane > 3 ||
        notes[i - 1]?.tick === tick || notes[i + 1]?.tick === tick) {
      history.length = 0;
      handRun = 0;
      continue;
    }
    const previous = history.at(-1);
    if (previous !== undefined) {
      jumps[Math.abs(lane - previous)]!++;
      transitionCount++;
      if (fourKeyHand(lane) !== fourKeyHand(previous)) {
        alternatingCount++;
        handRun = 0;
      }
    }
    longestSameHandRun = Math.max(longestSameHandRun, ++handRun);
    history.push(lane);
    if (history.length === 8) {
      eightGrams.add(history.join(''));
      eightGramCount++;
      history.shift();
    }
    if (history.length < 4) continue;
    windowCount++;
    const window = history.slice(-4);
    const gram = window.join('');
    fourGrams.set(gram, (fourGrams.get(gram) ?? 0) + 1);
    const cycle = fourLaneCycle(window);
    if (cycle) {
      cycles.set(cycle, (cycles.get(cycle) ?? 0) + 1);
      permutationCount++;
    }
    const [a, b, c, d] = window as [number, number, number, number];
    const step = b - a;
    if (Math.abs(step) === 1 && c - b === step && d - c === step) patterns.staircase++;
    else if (a === c && b === d && a !== b) patterns.trill++;
    else if (a === b || b === c || c === d) patterns.jack++;
    else if (cycle && fourKeyHand(a) === fourKeyHand(c)) patterns.alternatingRoll++;
    else if (a + d === 3 && b + c === 3) patterns.symmetric++;
    else if (!cycle) patterns.turn++;
    else patterns.other++;
  }
  const [cycle = null, count = 0] = [...cycles].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))[0] ?? [];
  const ratio = (count: number, total: number) => total ? count / total : null;
  const distribution = [...fourGrams.values()].sort((a, b) => b - a).map(count => count / windowCount);
  const topShare = (n: number) => distribution.slice(0, n).reduce((sum, value) => sum + value, 0);
  return {
    m12: { value: ratio(permutationCount, windowCount), details: { windowCount, permutationCount } },
    m13: { value: ratio(count, windowCount), details: { windowCount, cycle, count } },
    m14: { value: ratio(alternatingCount, transitionCount), details: { transitionCount, alternatingCount,
      sameLaneCount: jumps[0]!, sameHandOtherLaneCount: transitionCount - alternatingCount - jumps[0]!, longestSameHandRun } },
    m15: { value: transitionCount ? jumps.map(count => count / transitionCount) : null,
      details: { transitionCount, counts: jumps } },
    m16: { value: windowCount ? Object.fromEntries(Object.entries(patterns).map(([name, count]) =>
      [name, count / windowCount])) : null, details: { windowCount, counts: patterns } },
    m17: { value: windowCount ? {
      entropyBits: distribution.reduce((sum, p) => sum - p * Math.log2(p), 0),
      topShares: { 1: topShare(1), 4: topShare(4), 10: topShare(10) },
      uniqueEightGramRatio: ratio(eightGrams.size, eightGramCount),
    } : null, details: { windowCount, eightGramCount } },
  };
}

function nearby(candidates: readonly Candidate[], ms: number) {
  let lo = 0;
  let hi = candidates.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (candidates[mid]!.time_ms < ms - ONSET_WINDOW_MS - TIME_EPSILON_MS) lo = mid + 1;
    else hi = mid;
  }
  let end = lo;
  while (end < candidates.length && candidates[end]!.time_ms <= ms + ONSET_WINDOW_MS + TIME_EPSILON_MS) end++;
  return candidates.slice(lo, end);
}

function onsetCoverage(heads: Head[], candidates: Candidate[], threshold: number, missing?: MissingReason):
  Metric<number, { headCount: number; matchedCount: number; windowMs: number; strengthThreshold: number }> {
  const eligible = candidates.filter(candidate => candidate.strength >= threshold);
  const matchedCount = heads.filter(({ ms }) => nearby(eligible, ms).length > 0).length;
  const details = { headCount: heads.length, matchedCount, windowMs: ONSET_WINDOW_MS, strengthThreshold: threshold };
  if (missing || !heads.length) return { value: null, details, reason: missing ?? 'no_notes' };
  return { value: matchedCount / heads.length, details };
}

interface SoundCluster {
  band: Candidate['band'];
  strengthThird: number;
  beatTick: number;
  count: number;
  noteTypes: Record<string, number>;
  entropyBits: number;
}

function soundConsistency(heads: Head[], candidates: Candidate[], map: BpmMap, missing?: MissingReason):
  Metric<number, { matchedHeadCount: number; clusters: SoundCluster[] }> {
  if (missing) return { value: null, details: null, reason: missing };
  const groups = new Map<string, SoundCluster>();
  let matchedHeadCount = 0;
  for (const { note, ms } of heads) {
    const match = nearby(candidates, ms).sort((a, b) =>
      Math.abs(a.time_ms - ms) - Math.abs(b.time_ms - ms) || b.strength - a.strength)[0];
    if (!match) continue;
    // Equal-width strength thirds and exact quarter-note phase in the active timing segment.
    const strengthThird = Math.min(2, Math.floor(match.strength * 3));
    const beatTick = (note.tick - map.entryAt(note.tick).tick) % map.resolution;
    const key = `${match.band}:${strengthThird}:${beatTick}`;
    const group = groups.get(key) ?? {
      band: match.band, strengthThird, beatTick, count: 0,
      noteTypes: Object.create(null) as Record<string, number>, entropyBits: 0,
    };
    const type = note.type === 'hold' && note.slide_points?.length ? 'slide' : note.type;
    group.noteTypes[type] = (group.noteTypes[type] ?? 0) + 1;
    group.count++;
    groups.set(key, group);
    matchedHeadCount++;
  }
  const clusters = [...groups.values()];
  let sum = 0;
  for (const cluster of clusters) {
    for (const count of Object.values(cluster.noteTypes)) {
      const probability = count / cluster.count;
      cluster.entropyBits -= probability * Math.log2(probability);
    }
    sum += cluster.entropyBits;
  }
  const details = { matchedHeadCount, clusters };
  return clusters.length ? { value: sum / clusters.length, details } : { value: null, details, reason: 'no_matches' };
}

type Bar = { number: number; start: number; end: number; notes: ChartNote[]; energy: number };

function audioTick(map: BpmMap, offset: number, ms: number) {
  const tick = map.msToTick(ms - offset);
  const integer = Math.round(tick);
  return Math.abs(integer - tick) < 1e-7 ? integer : tick;
}

function measureBars(notes: ChartNote[], candidates: Candidate[], map: BpmMap, offset: number, duration: number) {
  let lastUsedTick = -1;
  for (const note of notes) lastUsedTick = Math.max(lastUsedTick, note.tick, noteEndTick(note) - 1);
  const lastCandidate = candidates.at(-1);
  if (!duration && lastCandidate) lastUsedTick = Math.max(lastUsedTick, audioTick(map, offset, lastCandidate.time_ms));
  const songEnd = duration > 0 ? audioTick(map, offset, duration) : 0;
  const bars: Bar[] = [];
  for (const [i, row] of map.entries.entries()) {
    // Match BpmMap.barLines segment anchoring, scaling its standard bar width to the chart resolution.
    const width = Math.max(1, Math.floor(ticksPerBar(row.beats_per_bar, row.beat_unit) * map.resolution / RESOLUTION));
    const segmentEnd = map.entries[i + 1]?.tick ?? Infinity;
    for (let start = row.tick; start < segmentEnd && (start < songEnd || start <= lastUsedTick); start += width) {
      bars.push({ number: bars.length + 1, start, end: Math.min(start + width, segmentEnd), notes: [], energy: 0 });
    }
  }
  let noteBar = 0;
  for (const note of notes) {
    while (bars[noteBar] && note.tick >= bars[noteBar]!.end) noteBar++;
    const bar = bars[noteBar];
    if (bar && note.tick >= bar.start) bar.notes.push(note);
  }
  let onsetBar = 0;
  for (const candidate of candidates) {
    const tick = audioTick(map, offset, candidate.time_ms);
    while (bars[onsetBar] && tick >= bars[onsetBar]!.end) onsetBar++;
    const bar = bars[onsetBar];
    if (bar && tick >= bar.start) bar.energy += candidate.strength;
  }
  return bars;
}

function agreement(a: Map<string, number>, b: Map<string, number>) {
  let matches = 0;
  for (const [event, count] of a) matches += Math.min(count, b.get(event) ?? 0);
  return matches;
}

function repeatedBars(bars: Bar[], resolution: number):
  Metric<{ rhythmAgreement: number; laneAgreement: number }, { pairCount: number }> {
  type Pattern = { count: number; rhythm: Map<string, number>; lanes: Map<string, number> };
  const groups = new Map<string, Pattern[]>();
  for (const bar of bars) {
    if (!bar.notes.length) continue;
    // With chart data alone, similar bars have equal widths and equal head counts per quarter note.
    const beatCounts = Array<number>(Math.ceil((bar.end - bar.start) / resolution)).fill(0);
    const pattern: Pattern = { count: bar.notes.length, rhythm: new Map(), lanes: new Map() };
    for (const note of bar.notes) {
      const tick = note.tick - bar.start;
      beatCounts[Math.floor(tick / resolution)]!++;
      const event = String(tick);
      const lane = `${event}:${note.lane}`;
      pattern.rhythm.set(event, (pattern.rhythm.get(event) ?? 0) + 1);
      pattern.lanes.set(lane, (pattern.lanes.get(lane) ?? 0) + 1);
    }
    const feature = `${bar.end - bar.start}:${beatCounts.join(',')}`;
    const group = groups.get(feature) ?? [];
    group.push(pattern);
    groups.set(feature, group);
  }
  let pairCount = 0;
  let rhythmSum = 0;
  let laneSum = 0;
  for (const group of groups.values()) {
    for (const [index, a] of group.entries()) {
      for (let j = index + 1; j < group.length; j++) {
        const b = group[j]!;
        rhythmSum += agreement(a.rhythm, b.rhythm) / a.count;
        laneSum += agreement(a.lanes, b.lanes) / a.count;
        pairCount++;
      }
    }
  }
  const details = { pairCount };
  return pairCount ? { value: { rhythmAgreement: rhythmSum / pairCount, laneAgreement: laneSum / pairCount }, details } :
    { value: null, details, reason: 'no_pairs' };
}

function intensityCorrelation(bars: Bar[], missing?: MissingReason):
  Metric<number, { bars: { bar: number; noteCount: number; onsetStrengthSum: number }[] }> {
  if (missing) return { value: null, details: null, reason: missing };
  const details = { bars: bars.map(bar => ({ bar: bar.number, noteCount: bar.notes.length, onsetStrengthSum: bar.energy })) };
  if (bars.length < 2) return { value: null, details, reason: 'zero_variance' };
  const meanNotes = bars.reduce((sum, bar) => sum + bar.notes.length, 0) / bars.length;
  const meanEnergy = bars.reduce((sum, bar) => sum + bar.energy, 0) / bars.length;
  let covariance = 0;
  let noteVariance = 0;
  let energyVariance = 0;
  for (const bar of bars) {
    const notes = bar.notes.length - meanNotes;
    const energy = bar.energy - meanEnergy;
    covariance += notes * energy;
    noteVariance += notes * notes;
    energyVariance += energy * energy;
  }
  if (!noteVariance || energyVariance <= bars.length * ENERGY_EPSILON ** 2) {
    return { value: null, details, reason: 'zero_variance' };
  }
  const correlation = covariance / Math.sqrt(noteVariance * energyVariance);
  return { value: Math.max(-1, Math.min(1, correlation)), details };
}

function slideHasSustain({ note, ms }: Head, candidates: Candidate[], map: BpmMap, duration: number): boolean {
  if (!note.slide_points?.length) return false;
  type Role = ReturnType<typeof primaryRole>;
  const start = map.tickToMs(note.tick);
  const checkpointTimes = [ms, ...note.slide_points.map(point => ms + map.tickToMs(note.tick + point.offset_tick) - start)];
  let prior: Map<Role, number> | undefined;
  for (const [i, at] of checkpointTimes.entries()) {
    const covered = new Map<Role, number>();
    for (const c of nearby(candidates, at)) {
      const end = roleSustainEndMs(c, i + 1 < checkpointTimes.length);
      if (!c.roles || end === undefined) continue;
      const role = primaryRole(c.roles);
      if (prior && (prior.get(role) ?? -Infinity) < Math.max(c.time_ms, at) + SLIDE_CONTINUITY_MS) continue;
      covered.set(role, Math.max(covered.get(role) ?? -Infinity, end));
    }
    if (!covered.size) return false;
    prior = covered;
  }
  return [...(prior?.values() ?? [])].some(end => end >= ms + duration - 1);
}

function holdSupport(heads: Head[], candidates: Candidate[], map: BpmMap, missing?: MissingReason):
  Metric<number, { holdCount: number; supportedNoteIds: number[] }> {
  const holds = heads.filter(({ note }) => note.type === 'hold');
  const supportedNoteIds: number[] = [];
  if (missing) return { value: null, details: { holdCount: holds.length, supportedNoteIds }, reason: missing };
  for (const head of holds) {
    const { note, ms } = head;
    const duration = map.tickToMs(noteEndTick(note)) - map.tickToMs(note.tick);
    if (nearby(candidates, ms).some(candidate => candidateSustainMs(candidate) + TIME_EPSILON_MS >= duration * 0.7) ||
        slideHasSustain(head, candidates, map, duration)) supportedNoteIds.push(note.id);
  }
  const details = { holdCount: holds.length, supportedNoteIds };
  return holds.length ? { value: supportedNoteIds.length / holds.length, details } :
    { value: null, details, reason: 'no_holds' };
}

interface ChordStrength {
  tick: number;
  noteIds: number[];
  strength: number | null;
  percentile: number | null;
}

function chordStrength(heads: Head[], candidates: Candidate[], missing?: MissingReason):
  Metric<number, { chordCount: number; matchedChordCount: number; chords: ChordStrength[] }> {
  if (missing) return { value: null, details: null, reason: missing };
  const frequencies = new Map<number, number>();
  for (const { strength } of candidates) frequencies.set(strength, (frequencies.get(strength) ?? 0) + 1);
  const percentiles = new Map<number, number>();
  let weaker = 0;
  for (const [strength, count] of [...frequencies].sort(([a], [b]) => a - b)) {
    percentiles.set(strength, (weaker + count / 2) / candidates.length);
    weaker += count;
  }
  const byTick = new Map<number, { ms: number; noteIds: number[] }>();
  for (const { note, ms } of heads) {
    // Chords count numeric lanes only. Legacy burst heads use lane 'both'.
    if (typeof note.lane !== 'number') continue;
    const chord = byTick.get(note.tick) ?? { ms, noteIds: [] };
    chord.noteIds.push(note.id);
    byTick.set(note.tick, chord);
  }
  const chords: ChordStrength[] = [];
  let sum = 0;
  let matchedChordCount = 0;
  for (const [tick, { ms, noteIds }] of byTick) {
    if (noteIds.length < 2) continue;
    let strength: number | null = null;
    for (const candidate of nearby(candidates, ms)) strength = Math.max(strength ?? 0, candidate.strength);
    const percentile = strength === null ? null : percentiles.get(strength)!;
    chords.push({ tick, noteIds, strength, percentile });
    if (percentile !== null) {
      sum += percentile;
      matchedChordCount++;
    }
  }
  const details = { chordCount: chords.length, matchedChordCount, chords };
  if (!matchedChordCount) return { value: null, details, reason: chords.length ? 'no_matches' : 'no_chords' };
  return { value: sum / matchedChordCount, details };
}

function handImbalance(bars: Bar[]) {
  const threshold = 0.6;
  let maxImbalance = 0;
  let longestRunAboveThreshold = 0;
  let run = 0;
  const windows = bars.map(({ number, notes }) => {
    const hands: [number, number] = [0, 0];
    for (const { lane } of notes) {
      if (typeof lane === 'number') hands[fourKeyHand(lane)]++;
    }
    const [left, right] = hands;
    const imbalance = left + right ? Math.abs(left - right) / (left + right) : 0;
    run = imbalance > threshold ? run + 1 : 0;
    maxImbalance = Math.max(maxImbalance, imbalance);
    longestRunAboveThreshold = Math.max(longestRunAboveThreshold, run);
    return { bar: number, left, right, imbalance };
  });
  return { value: { maxImbalance, longestRunAboveThreshold }, details: { threshold, bars: windows } };
}

interface RuleViolation {
  kind: 'input_limit' | 'rest' | 'jack' | 'trill';
  code: string;
  noteIds: number[];
  tick?: number;
}

function phraseRestViolations(difficulty: string, notes: ChartNote[], bars: Bar[],
  candidates: Candidate[], map: BpmMap, offset: number) {
  const rest = difficulty === 'NORMAL' ? map.resolution : difficulty === 'HARD' ? map.resolution / 2 : 0;
  if (!rest || notes.length < 2) return [];
  // Use every fourth bar boundary and, when available, the center of onset gaps of at least two beats.
  const boundaries = new Set(bars.filter(bar => bar.number > 1 && (bar.number - 1) % 4 === 0).map(bar => bar.start));
  for (let i = 1; i < candidates.length; i++) {
    const first = audioTick(map, offset, candidates[i - 1]!.time_ms);
    const next = audioTick(map, offset, candidates[i]!.time_ms);
    if (next - first >= 2 * map.resolution) boundaries.add((first + next) / 2);
  }
  const violations: RuleViolation[] = [];
  let nextIndex = 0;
  let latestEnd = -Infinity;
  let lastSounding: ChartNote | undefined;
  for (const tick of [...boundaries].sort((a, b) => a - b)) {
    while (nextIndex < notes.length && notes[nextIndex]!.tick < tick) {
      const note = notes[nextIndex++]!;
      const end = noteEndTick(note);
      if (end >= latestEnd) {
        lastSounding = note;
        latestEnd = end;
      }
    }
    const next = notes[nextIndex];
    if (lastSounding && next && next.tick - latestEnd < rest) violations.push({
      kind: 'rest', code: 'phrase_rest', noteIds: [lastSounding.id, next.id], tick,
    });
  }
  return violations;
}

function ruleViolations(chart: ChartV2, difficulty: Difficulty, notes: ChartNote[], bars: Bar[],
  candidates: Candidate[], map: BpmMap, offset: number) {
  const name = generationDifficultyKey(difficulty.name);
  const violations: RuleViolation[] = [];
  // The validator supplies slide checkpoints, thumb presets, and its playback decoder correction.
  for (const { code, note_ids: noteIds } of validateIssues({ ...chart, difficulties: [difficulty] })) {
    if (code === 'too_many_held' || code === 'too_many_at_once') violations.push({ kind: 'input_limit', code, noteIds });
    else if (code === 'R4') violations.push({ kind: 'rest', code, noteIds });
    // Use the existing lane-gap rule as the jack proxy where jacks are discouraged.
    else if (code === 'R2' && name !== 'GLIITCH') violations.push({ kind: 'jack', code, noteIds });
  }
  const restPairs = new Set(violations.filter(item => item.kind === 'rest').map(item => item.noteIds.join(',')));
  for (const item of phraseRestViolations(name, notes, bars, candidates, map, offset)) {
    const key = item.noteIds.join(',');
    if (!restPairs.has(key)) violations.push(item);
    restPairs.add(key);
  }
  if (name === 'HARD') {
    for (const run of tapTrills(notes, map.resolution, 10)) {
      violations.push({ kind: 'trill', code: 'trill_limit', noteIds: run.map(note => note.id), tick: run[0]!.tick });
    }
  }
  return { value: violations.length, details: { violations } };
}

const DIAGNOSTIC_GRIDS = [4, 8, 12, 16, 32] as const;

function gridDistribution(bars: Bar[], resolution: number, noteCount: number) {
  const counts = { 4: 0, 8: 0, 12: 0, 16: 0, 32: 0 };
  const ratios = { ...counts };
  const offGridNoteIds: number[] = [];
  for (const { start, notes } of bars) {
    for (const note of notes) {
      // Classify each head once, on the coarsest matching nominal subdivision.
      const division = DIAGNOSTIC_GRIDS.find(grid => ((note.tick - start) * grid) % (4 * resolution) === 0);
      if (division !== undefined) counts[division]++;
      else offGridNoteIds.push(note.id);
    }
  }
  if (noteCount) {
    for (const grid of DIAGNOSTIC_GRIDS) ratios[grid] = counts[grid] / noteCount;
  }
  return {
    value: { ratios, offGridCount: offGridNoteIds.length },
    details: { counts, offGridNoteIds },
  };
}

function densitySpike(bars: Bar[], noteCount: number, missing?: MissingReason):
  Metric<{ densityRatio: number; energyRank: number | null }, {
    peakBar: number; barCount: number; peakNoteCount: number; meanNoteCount: number;
    peakOnsetStrength: number | null; energyRankReason?: MissingReason;
  }> {
  if (!noteCount || !bars.length) return { value: null, details: null, reason: 'no_notes' };
  const peak = bars.reduce((a, b) => b.notes.length > a.notes.length ? b : a);
  const meanNoteCount = noteCount / bars.length;
  // Earliest bar wins a density tie. Energy uses descending competition rank.
  const energyRank = missing ? null : 1 + bars.filter(bar => bar.energy > peak.energy + ENERGY_EPSILON).length;
  return {
    value: { densityRatio: peak.notes.length / meanNoteCount, energyRank },
    details: { peakBar: peak.number, barCount: bars.length, peakNoteCount: peak.notes.length, meanNoteCount,
      peakOnsetStrength: missing ? null : peak.energy, ...(missing ? { energyRankReason: missing } : {}) },
  };
}
