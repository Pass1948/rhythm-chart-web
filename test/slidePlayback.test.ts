import { describe, expect, it } from 'vitest';
import type { ChartNote } from '../src/play/core/chart/types';
import { GAME_CONFIG } from '../src/play/core/config/gameConfig';
import { JudgeEngine } from '../src/play/core/rules/judge/judgeEngine';
import { canTransferSlide } from '../src/play/core/rules/judge/slideJudge';
import { projectSlideSample, slidePath, slidePositionAt } from '../src/play/slidePath';
import { simulateAllPerfect } from '../src/chartPlay/allPerfect';
import { LaneHoldCounter, PointerLaneTracker } from '../src/play/inputMapper';

const point = { timeMs: 1000, lane: 3, shape: 'slant' } as const;
const hold: ChartNote = { type: 'hold', lane: 0, timeMs: 400, durationMs: 1000, count: 0, slidePoints: [point] };
const zigzag: ChartNote = {
  ...hold, durationMs: 1900,
  slidePoints: [point, { timeMs: 1400, lane: 0, shape: 'rect' }, { timeMs: 1800, lane: 2, shape: 'slant' }],
};

describe('slide handoff', () => {
  it.each([[879, false], [880, true], [1000, true], [1120, true], [1121, false]])(
    'destination Down at %d has result %s', (time, succeeds) => {
      expect(canTransferSlide(point, 1400, time, true, null)).toBe(succeeds);
      const judge = new JudgeEngine([hold], GAME_CONFIG.judge, 100);
      judge.pressLane(0, 400);
      expect(judge.pressLane(3, time).some((event) => event.kind === 'holdTransferred')).toBe(succeeds);
    },
  );

  it.each([[45, true], [46, false]])('source release gap %d has result %s', (gap, succeeds) => {
    expect(canTransferSlide(point, 1400, 975 + gap, true, 975)).toBe(succeeds);
    const judge = new JudgeEngine([hold], GAME_CONFIG.judge, 100);
    judge.pressLane(0, 400);
    judge.releaseLane(0, 975);
    judge.pressLane(0, 980); // Source re-press must keep the original gap deadline.
    expect(judge.advance(1000)).toEqual([]);
    const events = judge.pressLane(3, 975 + gap);
    expect(events.some((event) => event.kind === 'holdTransferred')).toBe(succeeds);
    expect(events.filter((event) => event.kind === 'holdTick').map((event) => event.timeMs))
      .toEqual(succeeds ? [1020] : []);
    expect([...events, ...judge.finish()].filter((event) => event.kind === 'resolved').map((event) => event.grade))
      .toEqual([succeeds ? 'perfect' : 'miss']);
  });

  it('requires a fresh destination Down and resolves once at the inclusive deadline', () => {
    const judge = new JudgeEngine([hold], GAME_CONFIG.judge);
    judge.pressLane(0, 400);
    judge.pressLane(3, 800);
    expect(judge.pressLane(3, 1000)).toEqual([]);
    expect(judge.advance(1120)).toMatchObject([{ kind: 'resolved', grade: 'miss', timeMs: 1120 }]);
    expect(judge.finish()).toEqual([]);
  });

  it('does not let the frame clock commit a slide ahead of its corrected input clock', () => {
    const judge = new JudgeEngine([hold], GAME_CONFIG.judge, 100);
    judge.pressLane(0, 400);
    judge.advance(1200, 975);
    judge.releaseLane(0, 1000);
    expect(judge.pressLane(3, 1045)).toMatchObject([{ kind: 'holdTransferred' }, { kind: 'holdTick', timeMs: 1045 }]);
  });

  it('cannot transfer into a lane owned by another hold even after its physical release', () => {
    const other = { ...hold, lane: 3, slidePoints: [{ ...point, lane: 2 }] } as ChartNote;
    const judge = new JudgeEngine([hold, other], GAME_CONFIG.judge);
    judge.pressLane(0, 400);
    judge.pressLane(3, 400);
    judge.releaseLane(3, 990);
    expect(judge.pressLane(3, 1000)).toEqual([]);
    expect(judge.slideTargetForLane(0)).toBe(3);
    expect(judge.slideTargetForLane(3)).toBe(2);
  });

  it('honors the tail deadline, processes input first, and requires the final marker before release', () => {
    const short = { ...hold, durationMs: 650 };
    const judge = new JudgeEngine([short], GAME_CONFIG.judge, 50);
    judge.pressLane(0, 400);
    judge.releaseLane(0, 1050);
    expect(judge.pressLane(3, 1050)).toMatchObject([{ kind: 'holdTransferred' }, { kind: 'holdTick' }]);
    expect(judge.advance(1050)).toMatchObject([{ kind: 'resolved', grade: 'perfect', timeMs: 1050 }]);
    const early = new JudgeEngine([short], GAME_CONFIG.judge);
    early.pressLane(0, 400);
    early.pressLane(3, 940);
    expect(early.releaseLane(3, 999)).toMatchObject([{ kind: 'resolved', grade: 'miss' }]);
  });

  it('keeps one note and its ticks through a Z reversal and a right-angle handoff', () => {
    const judge = new JudgeEngine([zigzag], GAME_CONFIG.judge, 100);
    judge.pressLane(0, 400);
    judge.pressLane(3, 1000);
    judge.releaseLane(0, 1000); // The old lane release cannot resolve the hold.
    judge.releaseLane(3, 1400);
    expect(judge.pressLane(0, 1400)[0]).toMatchObject({ kind: 'holdTransferred', lane: 0 });
    judge.pressLane(2, 1800);
    judge.releaseLane(0, 1801);
    expect(judge.releaseLane(2, 1801).at(-1)).toMatchObject({ kind: 'resolved', grade: 'perfect', lane: 2 });
    expect(judge.finish()).toEqual([]);
    expect(simulateAllPerfect([zigzag], 'NORMAL', GAME_CONFIG, 120)).toMatchObject({ perfectCount: 1, missCount: 0 });
  });
});

describe('slide path in song time', () => {
  it('samples the same positions before and after entry on a Z path', () => {
    const full = slidePath(zigzag, 400, 2300);
    const clipped = slidePath(zigzag, 620, 1710);
    expect(clipped.slice(1, -1)).toEqual(full.filter((sample) => sample.timeMs > 620 && sample.timeMs < 1710));
    expect(slidePositionAt(zigzag, 700)).toMatchObject({ fromLane: 0, toLane: 3, mix: 0.5 });
    expect(slidePositionAt(zigzag, 1600)).toMatchObject({ fromLane: 0, toLane: 2, mix: 0.5 });
  });

  it('keeps a right-angle leg in the source lane and joins at one time', () => {
    expect(slidePositionAt(zigzag, 1200)).toMatchObject({ fromLane: 3, toLane: 3 });
    expect(slidePath(zigzag, 1300, 1500).filter((sample) => sample.timeMs === 1400)).toMatchObject([
      { fromLane: 3, toLane: 3, joint: true },
      { fromLane: 0, toLane: 2, mix: 0, depthLane: 3, joint: true },
    ]);
    const bend = slidePath(zigzag, 1400, 1400);
    const project = (lane: number, timeMs: number) => ({ x: lane * 100, y: timeMs + lane * 10, scale: 1, alpha: 1 });
    expect(bend.map((sample) => projectSlideSample(sample, project))).toMatchObject([
      { x: 300, y: 1430 }, { x: 0, y: 1430 },
    ]);
  });

  it('marks slide arrivals only at their destination, including slanted legs', () => {
    const arrivals = slidePath(zigzag, 620, 1900).filter((sample) => sample.arrival);
    expect(arrivals.map((sample) => [sample.timeMs, sample.fromLane])).toEqual([
      [1000, 3], [1400, 0], [1800, 2],
    ]);
  });
});

it('moves a captured touch to the slide destination without releasing another contact', () => {
  const tracker = new PointerLaneTracker();
  const contacts = new LaneHoldCounter();
  const judge = new JudgeEngine([hold], GAME_CONFIG.judge);
  tracker.down(42, 0);
  contacts.press(0);
  contacts.press(0);
  judge.pressLane(0, 400);
  const target = judge.slideTargetForLane(tracker.lane(42)!);
  expect(target).toBe(3);
  expect(tracker.move(42, target!)).toBe(0);
  expect(contacts.release(0)).toBe(false);
  expect(contacts.press(target!)).toBe(true);
  expect(judge.pressLane(target!, 1000, true)).toMatchObject([{ kind: 'holdTransferred', fromLane: 0, lane: 3 }]);
  expect(tracker.up(42)).toBe(3);
  expect(tracker.up(42)).toBeUndefined();
});
