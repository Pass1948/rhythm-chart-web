import { expect, it } from 'vitest';
import type { ChartNote } from '../src/core/schema.ts';
import { BpmMap } from '../src/core/timing.ts';
import { shapeLaneFlow } from '../src/generate/laneFlow.ts';
import { thumbIssues, thumbRules } from '../src/generate/rules.ts';
import type { SnappedCandidate } from '../src/generate/types.ts';

it('uses two or three same-lane taps for repeated sounds while retaining every onset', () => {
  const map = new BpmMap([{ tick: 0, bpm: 120 }]);
  const ticks = Array.from({ length: 16 }, (_, i) => 3840 + 960 * i);
  const notes: ChartNote[] = ticks.map((tick, id) => ({ id, tick, lane: id % 4, type: 'tap' }));
  const source = new Map(ticks.map((tick, i): [number, SnappedCandidate] => [tick, {
    tick, err_ms: 0, time_ms: map.tickToMs(tick), duration_ms: 30,
    strength: 0.72, band: i % 4 === 3 ? 'high' : 'low', roles: { perc: 1, harm: 0, vocal: 0 },
  }]));
  const rules = thumbRules('GLIITCH');
  shapeLaneFlow(notes, map, 'GLIITCH', source, new Map(), () => !thumbIssues(notes, map, 0, rules).length);
  const same = notes.slice(1).filter((note, i) => note.lane === notes[i]!.lane);
  expect(same.length).toBeGreaterThanOrEqual(4);
  expect(same.every(note => {
    const i = notes.indexOf(note);
    return source.get(note.tick)!.band === source.get(notes[i - 1]!.tick)!.band;
  })).toBe(true);
  expect(notes.some((note, i) => i >= 3 && notes.slice(i - 3, i).every(prior => prior.lane === note.lane))).toBe(false);
  expect(notes.map(note => note.tick)).toEqual(ticks);
  expect(thumbIssues(notes, map, 0, rules)).toEqual([]);
});
