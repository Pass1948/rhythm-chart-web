import { describe, expect, it } from 'vitest';
import type { Candidate } from '../src/analysis/types.ts';
import { exportUnity, newChart, validateIssues } from '../src/core/index.ts';
import type { ChartNote } from '../src/core/schema.ts';
import { BpmMap } from '../src/core/timing.ts';
import { thumbRules } from '../src/generate/rules.ts';
import { addAutomaticSlides } from '../src/generate/slides.ts';
import type { RepeatSpan } from '../src/generate/structure.ts';
import { generateChart } from '../src/generate/index.ts';
import { npsStats } from '../src/generate/generate.ts';
import { analyzeAudio } from '../src/analysis/analyze.ts';
import { chartMetrics } from '../src/generate/metrics.ts';
import { simulateAllPerfect } from '../src/chartPlay/allPerfect.ts';
import { toPlayChart } from '../src/chartPlay/toPlayChart.ts';
import { GAME_CONFIG } from '../src/play/core/config/gameConfig.ts';
import { ruleDifficulty } from '../src/play/playController.ts';
import { makeAnalysis, repeatingSlideAnalysis } from './synth04e.ts';
import { makeRepeatedAccentedChords } from './synthModes.ts';

const harmonic = { perc: 0.1, harm: 0.9, vocal: 0.2 };
const vocal = { perc: 0.1, harm: 0.4, vocal: 0.9 };
const hold = (id: number, tick: number, lane: number, length_tick = 960): ChartNote =>
  ({ id, tick, lane, type: 'hold', length_tick });
const tap = (id: number, tick: number, lane: number): ChartNote => ({ id, tick, lane, type: 'tap' });
const pad = (start = 30_720) => Array.from({ length: 32 }, (_, i) => tap(100 + i, start + i * 960, i % 4));

function fixture(notes: ChartNote[], difficulty = 'HARD') {
  const chart = newChart('', '', '', 40_000);
  chart.lanes = chart.keyMode = 4;
  chart.timing.bpm_map[0]!.bpm = 120;
  chart.difficulties = [{ name: difficulty, level: 0, notes }];
  const map = new BpmMap(chart.timing.bpm_map);
  const source = new Map<number, Candidate>();
  for (const note of notes.filter(note => note.type === 'hold')) {
    source.set(note.tick, { time_ms: map.tickToMs(note.tick), strength: 0.7, band: 'mid',
      duration_ms: 1100, sustain_ms_role: 1100, roles: harmonic });
  }
  const generate = (repeats: RepeatSpan[] = []) =>
    addAutomaticSlides(chart, map, source, thumbRules(difficulty), { sections: [], repeats });
  return { chart, map, source, generate };
}

describe('automatic slide postprocessing', () => {
  function alternatingFixture(difficulty: string, lanes: number[], bpm = 100, gap = 960, extras: ChartNote[] = []) {
    const taps = lanes.map((lane, i) => tap(i + 1, 3840 + i * gap, lane));
    const input = [...taps, ...extras, ...pad()].sort((a, b) => a.tick - b.tick || Number(a.lane) - Number(b.lane));
    const { chart, source } = fixture(input, difficulty);
    chart.timing.bpm_map[0]!.bpm = bpm;
    const map = new BpmMap(chart.timing.bpm_map);
    for (const note of [...taps, ...extras]) source.set(note.tick, {
      time_ms: map.tickToMs(note.tick), strength: 0.75, band: 'mid', duration_ms: 70, roles: harmonic,
    });
    const go = (repeats: RepeatSpan[] = []) =>
      addAutomaticSlides(chart, map, source, thumbRules(difficulty), { sections: [], repeats });
    return { chart, input, source, map, go };
  }

  it('uses every original tap as a head or checkpoint at the same time and lane', () => {
    const { chart, input, go } = alternatingFixture('HARD', [0, 1, 0]);
    const result = go();
    expect(result.notes).toEqual([{ ...input[0], type: 'hold', length_tick: 2160, slide_points: [
      { lane: 1, offset_tick: 960, shape: 'slant' }, { lane: 0, offset_tick: 1920, shape: 'slant' },
    ] }, ...input.slice(3)]);
    expect(result.stats).toMatchObject({ alternating_tap_slides: 1, alternating_taps_converted: 3 });
    expect(result.omitted).toEqual([]);
    expect(validateIssues({ ...chart, difficulties: [{ ...chart.difficulties[0]!, notes: result.notes }] })).toEqual([]);
    expect(chart.difficulties[0]!.notes).toEqual(input);
  });

  it('keeps the original taps when the quarter-beat tail or a checkpoint gap is too short', () => {
    for (const [bpm, gap] of [[162, 960], [120, 480], [125, 960]] as const) {
      const { input, go } = alternatingFixture('GLIITCH', [1, 2, 1], bpm, gap);
      expect(go().notes).toEqual(input);
    }
  });

  it('allows cross-hand paths only on GLIITCH and validates S8 overlap', () => {
    const hard = alternatingFixture('HARD', [1, 2, 1]);
    expect(hard.go().notes).toEqual(hard.input);
    const glitch = alternatingFixture('GLIITCH', [1, 2, 1]);
    expect(glitch.go().notes[0]?.slide_points?.map(point => point.lane)).toEqual([2, 1]);
    const opposite = tap(99, 4320, 3);
    const safe = alternatingFixture('GLIITCH', [0, 1, 0], 100, 960, [opposite]);
    expect(safe.go().notes[0]?.slide_points).toHaveLength(2);
    expect(safe.go().notes).toContain(opposite);
    const blocked = alternatingFixture('GLIITCH', [1, 2, 1], 100, 960, [tap(99, 4320, 0)]);
    blocked.source.set(4320, { ...blocked.source.get(4320)!, roles: vocal });
    expect(blocked.go().notes).toEqual(blocked.input);
  });

  it('keeps repeat shapes together and rolls both back when a copy is blocked', () => {
    const second = [tap(91, 19200, 0), tap(92, 20160, 1), tap(93, 21120, 0)];
    const repeat = { source: 3840, start: 19200, end: 23040, occurrence: 2, similarity: 0.98 };
    const clean = alternatingFixture('HARD', [0, 1, 0], 100, 960, second);
    expect(clean.go([repeat]).stats).toMatchObject({ alternating_tap_slides: 2, alternating_taps_converted: 6 });
    const blocked = alternatingFixture('HARD', [0, 1, 0], 100, 960, [...second, tap(94, 21600, 0)]);
    expect(blocked.go([repeat]).notes).toEqual(blocked.input);
    const incomplete = alternatingFixture('HARD', [0, 1, 0], 100, 960, second.slice(1));
    expect(incomplete.go([repeat]).notes).toEqual(incomplete.input);
  });

  it('pairs a six-tap staircase with its mirror and preserves each original input in playback', () => {
    const lanes = [0, 1, 2, 3, 2, 1];
    const mirror = lanes.map((lane, i) => tap(90 + i, 19200 + 960 * i, 3 - lane));
    const { chart, input, go } = alternatingFixture('GLIITCH', lanes, 100, 960, mirror);
    const repeat = { source: 3840, start: 19200, end: 26880, occurrence: 2, similarity: 0.8 };
    const result = go([repeat]);
    expect(result.stats).toMatchObject({ alternating_tap_slides: 2, alternating_taps_converted: 12,
      checkpoints: 10, mirrored_repeats: 1 });
    expect(result.notes.length + result.stats.checkpoints).toBe(input.length);
    const out = { ...chart, difficulties: [{ ...chart.difficulties[0]!, notes: result.notes }] };
    expect(validateIssues(out)).toEqual([]);
    const played = toPlayChart(exportUnity(out), 'GLIITCH');
    expect(simulateAllPerfect(played.notes, ruleDifficulty('GLIITCH'), GAME_CONFIG, 100))
      .toMatchObject({ cleared: true, missCount: 0 });
  });

  it('absorbs dense matching taps and keeps the strong grid attacks at their original lanes', () => {
    const { chart, input, go, map, source } = alternatingFixture('GLIITCH', [2, 1, 0, 1, 2, 1, 0, 1, 2], 162, 480);
    const run = input.slice(0, 9);
    run.forEach(({ tick }, i) => source.set(tick, { ...source.get(tick)!, strength: i % 2 ? 0.4 : 0.9 }));
    const result = go();
    const slide = result.notes[0]!;
    expect(slide.type).toBe('hold');
    expect(slide.slide_points?.slice(0, 3).map(p => [p.lane, p.offset_tick]))
      .toEqual([[0, 960], [2, 1920], [0, 2880]]);
    expect(slide.tick + slide.length_tick!).toBe(run.at(-1)!.tick);
    const points = slide.slide_points!.map(p => slide.tick + p.offset_tick);
    expect(map.tickToMs(slide.tick + slide.length_tick!) - map.tickToMs(points.at(-1)!)).toBeGreaterThanOrEqual(200);
    const absorbed = run.filter(note => note.tick !== slide.tick && !points.includes(note.tick));
    expect(absorbed).toHaveLength(5);
    expect(result.omitted).toEqual(absorbed);
    expect(result.stats.absorption_slides).toEqual([{
      note_id: slide.id, tick: slide.tick,
      absorbed_taps: absorbed.map(note => ({ note_id: note.id, tick: note.tick, lane: note.lane })),
    }]);
    expect(result.notes.slice(1)).toEqual(input.slice(9));
    expect(chart.difficulties[0]!.notes).toEqual(input);
    expect(validateIssues({ ...chart, difficulties: [{ ...chart.difficulties[0]!, notes: result.notes }] })).toEqual([]);
  });

  it('keeps both copies of a dense run if one copy has an intervening attack from a different role', () => {
    const lanes = [2, 1, 0, 1, 2, 1, 0, 1, 2];
    const repeats = [{ source: 3840, start: 19200, end: 24480, occurrence: 2, similarity: 0.8 }];
    const mirror = lanes.map((lane, i) => tap(90 + i, 19200 + 480 * i, 3 - lane));
    const clean = alternatingFixture('GLIITCH', lanes, 162, 480, mirror);
    expect(clean.go(repeats).stats.absorption_slides).toHaveLength(2);
    const blocked = alternatingFixture('GLIITCH', lanes, 162, 480, mirror);
    for (const { tick } of mirror.filter((_, i) => i % 3 === 1)) {
      blocked.source.set(tick, { ...blocked.source.get(tick)!, roles: vocal });
    }
    expect(blocked.go(repeats).notes).toEqual(blocked.input);
  });

  it('preserves a dense run at HARD and when GLIITCH cannot release before an external note', () => {
    const hard = alternatingFixture('HARD', [0, 1, 0, 1], 162, 480);
    expect(hard.go().notes).toEqual(hard.input);
    const blocked = alternatingFixture('GLIITCH', [2, 1, 0, 1], 162, 480, [tap(50, 5520, 0)]);
    blocked.source.set(5520, { ...blocked.source.get(5520)!, roles: vocal });
    expect(blocked.go().notes).toEqual(blocked.input);
  });

  it('extends the tail only to the first usable grid position and keeps an S8 tap on the other hand', () => {
    const short = alternatingFixture('GLIITCH', [2, 1, 0, 1], 162, 480);
    const slide = short.go().notes[0]!;
    expect(slide.slide_points?.map(p => [p.lane, p.offset_tick])).toEqual([[0, 960]]);
    expect(slide.length_tick).toBe(1680);
    const opposite = tap(99, 4560, 3);
    const safe = alternatingFixture('GLIITCH', [0, 1, 0, 1, 0, 1], 162, 480, [opposite]);
    safe.source.set(opposite.tick, { ...safe.source.get(opposite.tick)!, roles: vocal });
    const result = safe.go();
    expect(result.stats.absorption_slides).toHaveLength(1);
    expect(result.notes).toContain(opposite);
    expect(result.omitted).not.toContain(opposite);
  });

  it('makes a same-hand two-checkpoint slide from one sustained sound without a second hold', () => {
    const input = [tap(1, 3840, 0), ...pad()];
    const { chart, map, source } = fixture(input);
    source.set(3840, { time_ms: 2000, strength: 0.7, band: 'mid',
      duration_ms: 50, sustain_ms_role: 1250, roles: harmonic });
    const result = addAutomaticSlides(chart, map, source, thumbRules('HARD'), undefined,
      { endTick: 76_800, rests: [], holdPercent: 9 });
    expect(result.notes[0]).toEqual({ ...input[0], type: 'hold', length_tick: 2400, slide_points: [
      { lane: 1, offset_tick: 960, shape: 'slant' }, { lane: 0, offset_tick: 1920, shape: 'slant' },
    ] });
    expect(result.notes.slice(1)).toEqual(input.slice(1));
    expect(chart.difficulties[0]!.notes).toEqual(input);
  });

  it('uses a weak secondary tap as a slant checkpoint and preserves the original when a strong tap blocks the path', () => {
    const input = [hold(1, 3840, 0), tap(2, 4800, 1), ...pad()];
    const { chart, map, source } = fixture(input);
    const secondary: Candidate = { time_ms: 2500, strength: 0.45, band: 'low',
      duration_ms: 100, sustain_ms_role: 100, roles: { perc: 0.9, harm: 0.2, vocal: 0.1 } };
    source.set(4800, secondary);
    const generate = (holdPercent = 9) => addAutomaticSlides(chart, map, source, thumbRules('HARD'), undefined,
      { endTick: 76_800, rests: [], holdPercent });
    expect(generate(0).notes).toEqual(input);
    const generated = generate();
    expect(generated.notes[0]?.slide_points).toEqual([{ lane: 1, offset_tick: 960, shape: 'slant' }]);
    expect(generated.notes.slice(1)).toEqual(input.slice(2));
    input.splice(1, 0, tap(99, 4320, 3));
    source.set(4320, { ...secondary, time_ms: 2250, strength: 0.8 });
    expect(generate().notes).toEqual(input);
  });

  it('keeps a strong onset playable as a rect checkpoint when replacing the chord inside a HARD slide', () => {
    const input = [tap(1, 3840, 0), tap(2, 4800, 1), tap(3, 4800, 3), ...pad()];
    const { chart, map, source } = fixture(input);
    source.set(3840, { time_ms: 2000, strength: 0.7, band: 'mid',
      duration_ms: 50, sustain_ms_role: 850, roles: harmonic });
    source.set(4800, { time_ms: 2500, strength: 0.85, band: 'low',
      duration_ms: 50, sustain_ms_role: 100, roles: { perc: 0.9, harm: 0.2, vocal: 0.1 } });
    const result = addAutomaticSlides(chart, map, source, thumbRules('HARD'), undefined,
      { endTick: 76_800, rests: [], holdPercent: 9 });
    expect(result.notes[0]?.slide_points).toEqual([{ lane: 1, offset_tick: 960, shape: 'rect' }]);
    expect(result.notes.slice(1)).toEqual(input.slice(3));
  });

  it('restores the original notes when the release interval fails editor validation', () => {
    const input = [tap(1, 3840, 0), tap(2, 4800, 1), tap(3, 5520, 1), ...pad()];
    const { chart, map, source } = fixture(input);
    source.set(3840, { time_ms: 2000, strength: 0.7, band: 'mid',
      duration_ms: 50, sustain_ms_role: 760, roles: harmonic });
    source.set(4800, { time_ms: 2500, strength: 0.5, band: 'low',
      duration_ms: 50, sustain_ms_role: 100, roles: { perc: 0.9, harm: 0.2, vocal: 0.1 } });
    const result = addAutomaticSlides(chart, map, source, thumbRules('HARD'), undefined,
      { endTick: 76_800, rests: [], holdPercent: 9 });
    expect(result.notes).toEqual(input);
    expect(result.omitted).toEqual([]);
  });

  it('mirrors the same sustained slide on an equally supported repeat', () => {
    const input = [hold(1, 3840, 0), hold(2, 19_200, 0), ...pad()];
    const { chart, map, source } = fixture(input);
    const result = addAutomaticSlides(chart, map, source, thumbRules('HARD'), {
      sections: [], repeats: [{ source: 3840, start: 19_200, end: 26_880, occurrence: 2 }],
    }, { endTick: 76_800, rests: [], holdPercent: 9 });
    expect(result.notes.slice(0, 2).map(note => [note.lane, note.slide_points?.[0]?.lane])).toEqual([[0, 1], [3, 2]]);
    expect(result.stats).toMatchObject({ sustained_slides: 2, mirrored_repeats: 1 });
  });

  it('keeps the assigned lanes when joining holds in a close musical repeat', () => {
    const input = [hold(1, 3840, 0), hold(2, 5280, 1),
      hold(3, 19200, 0), hold(4, 20640, 1), ...pad()];
    const { generate } = fixture(input);
    const result = generate([{ source: 3840, start: 19200, end: 26880, occurrence: 2, similarity: 0.98 }]);
    expect(result.notes.slice(0, 2).map(note => [note.lane, note.slide_points?.[0]?.lane]))
      .toEqual([[0, 1], [0, 1]]);
    expect(result.stats).toMatchObject({ slides: 2, mirrored_repeats: 0 });
  });

  it('keeps both close-repeat heads when the sustained slide fails at the second release', () => {
    const input = [hold(1, 3840, 0), hold(2, 19_200, 0), tap(3, 21_120, 1), ...pad()];
    const { chart, map, source } = fixture(input, 'GLIITCH');
    const result = addAutomaticSlides(chart, map, source, thumbRules('GLIITCH'), {
      sections: [], repeats: [{ source: 3840, start: 19_200, end: 26_880, occurrence: 2, similarity: 0.98 }],
    }, { endTick: 76_800, rests: [], holdPercent: 9 });
    expect(result.notes).toEqual(input);
    expect(result.stats.slides).toBe(0);
  });

  it('connects sustained adjacent holds at the original onset and exports the existing slide format', () => {
    const original = [hold(1, 3840, 0), hold(2, 5280, 1), ...pad()];
    const { chart, generate } = fixture(original);
    const result = generate();
    expect(result.notes[0]).toEqual({ ...original[0], length_tick: 3360,
      slide_points: [{ lane: 1, offset_tick: 1440, shape: 'slant' }] });
    expect(result.notes).toHaveLength(original.length - 1);
    expect(result.stats).toMatchObject({ slides: 1, checkpoints: 1, mirrored_repeats: 0 });
    expect(chart.difficulties[0]!.notes).toEqual(original);
    chart.difficulties[0]!.notes = result.notes;
    expect(validateIssues(chart)).toEqual([]);
    expect(exportUnity(chart).format).toBe('four-key-unity.v3');
  });

  it.each(['different role', 'ends at next attack', 'legacy estimate only', 'invalid continuous estimate'])(
    'keeps ordinary holds when the continuous sound evidence is missing (%s)', kind => {
      const input = [hold(1, 3840, 0), hold(2, 5280, 1), ...pad()];
      const { source, generate } = fixture(input);
      if (kind === 'different role') source.get(5280)!.roles = vocal;
      else if (kind === 'ends at next attack') source.get(3840)!.sustain_ms_role = 750;
      else if (kind === 'legacy estimate only') delete source.get(3840)!.sustain_ms_role;
      else Object.assign(source.get(3840)!, { sustain_ms_role: 750, sustain_ms_continuous: NaN });
      expect(generate().notes).toEqual(input);
    },
  );

  it('reuses a source slide with mirrored lanes and the same checkpoint shape in a detected repeat', () => {
    const input = [hold(1, 3840, 0), hold(2, 5280, 1),
      hold(3, 19200, 0), hold(4, 20640, 1), ...pad()];
    const { source, generate } = fixture(input);
    source.get(5280)!.strength = 0.93;
    source.get(20640)!.strength = 0.92;
    const result = generate([{ source: 3840, start: 19200, end: 26880, occurrence: 2 }]);
    expect(result.notes.slice(0, 2)).toEqual([
      { ...input[0], length_tick: 3360, slide_points: [{ lane: 1, offset_tick: 1440, shape: 'rect' }] },
      { ...input[2], lane: 3, length_tick: 3360, slide_points: [{ lane: 2, offset_tick: 1440, shape: 'rect' }] },
    ]);
    expect(result.stats.mirrored_repeats).toBe(1);
    source.get(20640)!.strength = 0.6;
    expect(generate([{ source: 3840, start: 19200, end: 26880, occurrence: 2 }]).notes.slice(1, 3))
      .toEqual(input.slice(2, 4));
  });

  it('retains the repeated holds when a proposed mirror conflicts with a tap near the new head', () => {
    const input = [hold(1, 3840, 0), hold(2, 5280, 1), tap(5, 18960, 3),
      hold(3, 19200, 0), hold(4, 20640, 1), ...pad()];
    const result = fixture(input).generate([{ source: 3840, start: 19200, end: 26880, occurrence: 2 }]);
    expect(result.stats).toMatchObject({ slides: 1, mirrored_repeats: 0 });
    expect(result.notes.slice(1, 4)).toEqual(input.slice(2, 5));
  });

  it('allows a single opposing tap only on a GLIITCH slide that stays in one hand', () => {
    const input = [hold(1, 3840, 0), tap(3, 4560, 2), hold(2, 5280, 1), ...pad()];
    expect(fixture(input).generate().notes).toEqual(input);
    const result = fixture(input, 'GLIITCH').generate();
    expect(result.stats.slides).toBe(1);
    expect(result.notes.find(note => note.id === 3)).toEqual(input[1]);
    const crossing = [input[0]!, input[1]!, hold(2, 5280, 2), ...pad()];
    expect(fixture(crossing, 'GLIITCH').generate().notes).toEqual(crossing);
  });

  it('reserves two-lane moves for GLIITCH and leaves low difficulties untouched', () => {
    const input = [hold(1, 3840, 0), hold(2, 5280, 2), ...pad()];
    expect(fixture(input).generate().notes).toEqual(input);
    expect(fixture(input, 'GLIITCH').generate().notes[0]?.slide_points?.[0]?.lane).toBe(2);
    const adjacent = [input[0]!, hold(2, 5280, 1), ...pad()];
    for (const difficulty of ['EASY', 'NORMAL']) expect(fixture(adjacent, difficulty).generate().notes).toEqual(adjacent);
  });

  it('uses the section quota even when analysis detected just one section', () => {
    const chains = [3840, 26_880, 46_080].flatMap((tick, i) => [
      hold(1 + 2 * i, tick, 0), hold(2 + 2 * i, tick + 1440, 1),
    ]);
    const backing = Array.from({ length: 60 }, (_, i) => tap(100 + i, 57_600 + 960 * i, i % 4));
    const { chart, map, source } = fixture([...chains, ...backing]);
    chart.song.duration_ms = 65_000;
    const result = addAutomaticSlides(chart, map, source, thumbRules('HARD'), {
      sections: [{ start_ms: 0, end_ms: 65_000, energy: 1 }], repeats: [],
    });
    expect(result.stats).toMatchObject({ eligible_groups: 3, slides: 2, checkpoints: 2 });
  });

  it('can join a brief audio-backed overlap without shortening either original hold', () => {
    const next = hold(2, 5280, 2);
    const eligible = fixture([hold(1, 3840, 0, 1680), next, ...pad()], 'GLIITCH').generate();
    expect(eligible.notes[0]).toMatchObject({ length_tick: 3360, slide_points: [{ lane: 2, offset_tick: 1440 }] });
    const tooLong = [hold(1, 3840, 0, 2160), next, ...pad()];
    expect(fixture(tooLong, 'GLIITCH').generate().notes).toEqual(tooLong);
  });

  it('runs after ordinary generation and accounts for the retained checkpoint as a playable input', () => {
    const onset = (time_ms: number, strength: number, sustain_ms_role = 50): Candidate =>
      ({ time_ms, strength, sustain_ms_role, duration_ms: 50, band: 'mid', roles: harmonic });
    const candidates = [onset(2500, 0.99, 1250), onset(3500, 0.91, 900),
      ...Array.from({ length: 40 }, (_, i) => onset(8000 + 500 * i, 0.75))];
    const generated = generateChart(makeAnalysis(candidates, 120, 0, 35_000), {
      difficulty: 'GLIITCH', four_key_simultaneous: 0,
    });
    expect(generated.notes[0]?.slide_points).toEqual([{ offset_tick: 1920, lane: 2, shape: 'rect' }]);
    expect(generated.stats.slides).toMatchObject({ slides: 1, checkpoints: 1 });
    expect(generated.stats.drop_reasons!.kept_candidates).toBe(generated.notes.length + 1);
    expect(generated.stats.drop_reasons!.extra_chord_notes).toBe(0);
    expect(generated.validation).toMatchObject({ error_count: 0, warning_count: 0 });
  });

  it('includes the checkpoints in input density', () => {
    const { map } = fixture([]);
    const slide = { ...hold(1, 3840, 0, 2400), slide_points: [{ offset_tick: 1440, lane: 1 as const, shape: 'slant' as const }] };
    expect(npsStats([slide], map)).toEqual(npsStats([tap(1, 3840, 0), tap(2, 5280, 1)], map));
  });

  it('takes repeat information through generation, Unity export and the play simulation', () => {
    const analysis = repeatingSlideAnalysis();
    const result = generateChart(analysis, { difficulty: 'GLIITCH' });
    expect(result.stats.slides).toMatchObject({ slides: 2, checkpoints: 2, mirrored_repeats: 0 });
    expect(result.notes.filter(note => note.slide_points).map(note => [note.lane, note.slide_points![0]!.lane]))
      .toEqual([[0, 2], [0, 2]]);
    expect(chartMetrics(result.chart, analysis).m6.value).toBe(1);
    const disconnected = { ...analysis, candidates: analysis.candidates.map(candidate =>
      candidate.time_ms === 2500 ? { ...candidate, sustain_ms_role: 1000 } : candidate) };
    expect(chartMetrics(result.chart, disconnected).m6.value).toBe(0.5);
    const exported = exportUnity(result.chart);
    const playable = toPlayChart(exported, 'GLIITCH');
    const played = simulateAllPerfect(playable.notes, ruleDifficulty('GLIITCH'), GAME_CONFIG, 120);
    expect(played).toMatchObject({ cleared: true, missCount: 0 });
  });

  it('generates slides from repeated sounding chords with accents and detects an interrupted chord', async () => {
    const sr = 22_050;
    const samples = makeRepeatedAccentedChords();
    const options = { sensitivity: 75, manual: { bpm: 120, audio_offset_ms: 0 } };
    const found = await analyzeAudio(samples, options);
    const first = found.candidates.find(c => Math.abs(c.time_ms - 2500) < 25)!;
    const second = found.candidates.find(c => Math.abs(c.time_ms - 3500) < 25)!;
    expect(first.time_ms + first.sustain_ms_role!).toBeCloseTo(second.time_ms, 0);
    expect(first.time_ms + first.sustain_ms_continuous!).toBeGreaterThan(second.time_ms + 35);
    const generated = generateChart(found, { difficulty: 'GLIITCH' });
    const slideStarts = generated.notes.filter(note => note.slide_points?.length).map(note => note.tick);
    expect(slideStarts).toEqual(expect.arrayContaining([4800, 20160, 35520]));
    expect(generated.stats.slides).toMatchObject({ slides: slideStarts.length, checkpoints: slideStarts.length,
      mirrored_repeats: 0, alternating_tap_slides: 0 });
    expect(generated.validation).toMatchObject({ error_count: 0, warning_count: 0 });
    const disconnected = samples.slice();
    disconnected.fill(0, Math.round(3400 * sr / 1000), Math.round(3500 * sr / 1000));
    const withSilence = await analyzeAudio(disconnected, options);
    const interrupted = withSilence.candidates.find(c => Math.abs(c.time_ms - 2500) < 25)!;
    expect(interrupted.sustain_ms_continuous).toBeUndefined();
  });
});
