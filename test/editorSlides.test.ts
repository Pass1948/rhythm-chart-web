import { afterEach, describe, expect, it } from 'vitest';
import { exportUnity, chartToJson, chartFromJson, newChart } from '../src/core/index.ts';
import type { ChartNote } from '../src/core/schema.ts';
import { retimeChart } from '../src/core/retime.ts';
import { addSlidePoint, applySlidePreset, dragSlidePoint, editSlidePoint, hitSlidePoint, slideGeometry, hitSlide, slidePointGapWarning } from '../src/editor/js/slide_edit.ts';
// @ts-expect-error 편집기 JS 모듈
import { History, makeClip, removeNotes, setKeyMode, swapLane, tryMoveGroup, tryMoveGroupByMs, tryPaste, tryUpdate } from '../src/editor/js/edit_rules.js';
// @ts-expect-error 편집기 JS 모듈
import { BpmMap } from '../src/editor/js/timing.js';
// @ts-expect-error 편집기 JS 모듈
import { movePatch } from '../src/editor/js/note_ops.js';
// @ts-expect-error 편집기 JS 모듈
import { hitNote, layoutFor } from '../src/editor/js/timeline_rules.js';

const hold: ChartNote = { id: 1, type: 'hold', lane: 0, tick: 120, length_tick: 3840 };
const map = new BpmMap([{ tick: 0, bpm: 120 }, { tick: 960, bpm: 240 }]);
const step = 240;

afterEach(() => setKeyMode(2));

describe('슬라이드 경유점 입력', () => {
  it('헤드가 격자 밖에 있어도 경유점의 절대 위치를 스냅하고 시간순으로 반환한다', () => {
    const added = addSlidePoint(hold, step);
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    const first = added.points[0]!;
    expect((hold.tick + first.offset_tick) % step).toBe(0);
    expect(first.lane).not.toBe(hold.lane);
    const note = { ...hold, slide_points: added.points };
    const second = addSlidePoint(note, step);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const reordered = editSlidePoint({ ...note, slide_points: second.points }, 1, { offset_tick: 110, lane: 3, shape: 'rect' }, step);
    expect(reordered).toEqual({ ok: true, points: [{ offset_tick: 120, lane: 3, shape: 'rect' }, second.points[0]] });
    expect(editSlidePoint(note, 0, { offset_tick: 0 }, step).ok).toBe(false);
    expect(editSlidePoint({ ...note, slide_points: second.points }, 0, { offset_tick: second.points[1]!.offset_tick }, step).ok).toBe(false);
    expect(editSlidePoint(note, 0, null, step)).toEqual({ ok: true, points: [] });
    expect(addSlidePoint({ ...hold, tick: 0, length_tick: step }, step).ok).toBe(false);
  });

  it('프리셋은 실제 변속 구간의 ms 간격과 꼬리 여유를 만족하는 위치를 찾는다', () => {
    const long = { ...hold, length_tick: 6720 };
    for (const [preset, lanes, shape] of [
      ['leftRight', [0, 3], 'slant'], ['rightLeft', [3, 0], 'slant'],
      ['zigzag', [0, 3, 0, 3], 'slant'], ['rect', [0, 3], 'rect'],
    ] as const) {
      const result = applySlidePreset(long, preset, step, map);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect([result.lane, ...result.points.map((p) => p.lane)]).toEqual(lanes);
      let previous = map.tickToAudioMs(long.tick);
      result.points.forEach((point, index) => {
        const tick = long.tick + point.offset_tick;
        const ms = map.tickToAudioMs(tick);
        expect(tick % step).toBe(0);
        expect(point.shape).toBe(shape);
        expect(ms - previous).toBeGreaterThanOrEqual(index === 0 ? 261 : 400);
        previous = ms;
      });
      expect(map.tickToAudioMs(long.tick + long.length_tick) - previous).toBeGreaterThan(120);
    }
    expect(applySlidePreset(hold, 'zigzag', step, map)).toEqual({ ok: false, reason: expect.stringContaining('400ms') });
  });
});

describe('타임라인 경유점 편집', () => {
  const note: ChartNote = { ...hold, slide_points: [
    { offset_tick: 840, lane: 1, shape: 'rect' }, { offset_tick: 1800, lane: 2, shape: 'slant' },
  ] };
  const axes = {
    tickAt: (pixel: number) => pixel * 24,
    laneAt: (pixel: number) => pixel >= 0 && pixel < 80 ? Math.floor(pixel / 20) : -1,
  };
  const grab = { time: 42, lane: 30, centerTime: 40 };

  it('잡은 위치를 보정한 뒤 절대 격자에 맞추고 이동한 점을 시간순으로 재정렬한다', () => {
    const result = dragSlidePoint(note, 0, grab, { time: 100, lane: 70 }, axes, step);
    expect(result).toEqual({ ok: true, points: [note.slide_points![1], { offset_tick: 2280, lane: 3, shape: 'rect' }], index: 1, changed: true });
    expect(note.slide_points![0]!.offset_tick).toBe(840);
  });

  it('헤드나 꼬리 밖의 시간은 가장 가까운 내부 격자에 고정하며 자유 격자도 지원한다', () => {
    expect(dragSlidePoint(note, 0, grab, { time: -50, lane: 30 }, axes, step)).toMatchObject({ points: [{ offset_tick: 120 }, note.slide_points![1]] });
    expect(dragSlidePoint(note, 0, grab, { time: 500, lane: 30 }, axes, 0)).toMatchObject({ points: [note.slide_points![1], { offset_tick: 3839 }] });
    const short = { ...note, length_tick: 100, slide_points: [{ ...note.slide_points![0]!, offset_tick: 20 }] };
    expect(dragSlidePoint(short, 0, grab, { time: 70, lane: 30 }, axes, step)).toMatchObject({ ok: false, reason: expect.stringContaining('격자') });
  });

  it('레인만 바꾸면 기존 틱을 유지하고 같은 레인 연속이나 같은 시각은 거절한다', () => {
    const offGrid = { ...note, slide_points: [{ ...note.slide_points![0]!, offset_tick: 841 }, note.slide_points![1]!] };
    expect(dragSlidePoint(offGrid, 0, grab, { time: 42, lane: 70 }, axes, step)).toMatchObject({ points: [{ offset_tick: 841, lane: 3 }, note.slide_points![1]] });
    for (const lane of [10, 50]) {
      expect(dragSlidePoint(note, 0, grab, { time: 42, lane }, axes, step)).toMatchObject({ ok: false, reason: expect.stringContaining('이전 레인') });
    }
    expect(dragSlidePoint(note, 0, grab, { time: 82, lane: 70 }, axes, step)).toMatchObject({ ok: false, reason: expect.stringContaining('같은 위치') });
    expect(dragSlidePoint(note, 0, grab, { time: 42, lane: 85 }, axes, step)).toMatchObject({ changed: false });
  });

  it('캔버스에서 지정한 시각과 레인에 추가하며 간격 권장은 편집을 막지 않는다', () => {
    const result = addSlidePoint(note, step, { tick: 1201, lane: 3 });
    expect(result).toMatchObject({ ok: true, points: [note.slide_points![0], { offset_tick: 1080, lane: 3 }, note.slide_points![1]] });
    if (result.ok) expect(slidePointGapWarning(note, result.points, map)).toContain('400ms');
    expect(addSlidePoint(note, step, { tick: 1201, lane: 1 })).toMatchObject({ ok: false });
    expect(addSlidePoint(note, step, { tick: note.tick, lane: 3 })).toMatchObject({ ok: false });
    const returnsToHead = { ...note, slide_points: [note.slide_points![0]!, { ...note.slide_points![1]!, lane: 0 as const }] };
    expect(editSlidePoint(returnsToHead, 0, null, step)).toMatchObject({ ok: false, reason: expect.stringContaining('이전 레인') });
  });

  it('가장 가까운 경유점만 판정하고 모서리와 꼬리는 마커에 포함하지 않는다', () => {
    const path = slideGeometry(note, (tick, lane) => ({ x: tick / 100, y: lane * 20 }));
    expect(hitSlidePoint(path, 10, 23, 8)).toBe(0);
    expect(hitSlidePoint(path, 10, 0, 8)).toBeNull();
    expect(hitSlidePoint(path, 40, 40, 8)).toBeNull();
  });
});

describe('공용 노트 편집과 슬라이드', () => {
  const note: ChartNote = { ...hold, lane: 1, slide_points: [
    { offset_tick: 600, lane: 0, shape: 'slant' }, { offset_tick: 1800, lane: 2, shape: 'rect' },
  ] };

  it('시간·레인 이동과 길이 변경에서 상대 틱을 보존하고 경계 위반은 거절한다', () => {
    setKeyMode(4);
    const list = [note];
    const moved = tryUpdate(list, 1, { tick: 480, lane: 2 });
    expect(moved.note).toMatchObject({ tick: 480, lane: 2, slide_points: [
      { offset_tick: 600, lane: 1, shape: 'slant' }, { offset_tick: 1800, lane: 3, shape: 'rect' },
    ] });
    expect(tryMoveGroup(list, [1], 240, null, 1).notes[0]).toMatchObject({ tick: 360, slide_points: moved.note.slide_points });
    expect(tryMoveGroup(list, [1], 240, null, -1).ok).toBe(false);
    expect(tryUpdate(list, 1, { tick: 720, length_tick: 1920 }).note.slide_points).toEqual(note.slide_points);
    expect(tryUpdate(list, 1, { length_tick: 1800 })).toEqual({ ok: false, reason: expect.stringContaining('경유점') });
    const short = { ...note, tick: 480, length_tick: 1000, slide_points: [{ offset_tick: 900, lane: 2, shape: 'slant' }] };
    expect(tryMoveGroupByMs([short], [1], -220, map).ok).toBe(false);
    expect(list[0]).toBe(note);
  });

  it('복제·반전·레인 앵커와 단타 변환 및 되돌리기에 필드를 연동한다', () => {
    setKeyMode(4);
    const clip = makeClip([note], [1]);
    const pasted = tryPaste([], clip, 480, null, true, 0).notes[0];
    expect(pasted).toMatchObject({ tick: 480, lane: 1, slide_points: [
      { offset_tick: 600, lane: 2, shape: 'slant' }, { offset_tick: 1800, lane: 0, shape: 'rect' },
    ] });
    expect(swapLane([note], 1).note.slide_points.map((point: { lane: number }) => point.lane)).toEqual([3, 1]);
    expect(clip.items[0].slide_points[0]).not.toBe(note.slide_points![0]);
    const tap = tryUpdate([note], 1, { type: 'tap', length_tick: undefined }).note;
    expect(tap).not.toHaveProperty('slide_points');
    const history = new History();
    history.push(JSON.stringify([note]));
    const deleted = JSON.stringify(removeNotes([note], [1]));
    expect(JSON.parse(history.undo(deleted))).toEqual([note]);
    expect(JSON.parse(history.redo(JSON.stringify([note])))).toEqual([]);
    setKeyMode(2);
    expect(tryPaste([], clip, 480).ok).toBe(false);
  });

  it('BPM 재계산에서 상대 틱을 보존하고 꼬리가 경유점을 지나면 적용을 거절한다', () => {
    const chart = newChart('편집', '', 'song.mp3', 8000);
    chart.keyMode = chart.lanes = 4;
    chart.difficulties[0]!.notes = [note];
    const longer = retimeChart(chart, [{ tick: 0, bpm: 150 }], 0);
    expect(longer.chart.difficulties[0]!.notes[0]!.slide_points).toEqual(note.slide_points);
    expect(() => retimeChart(chart, [{ tick: 0, bpm: 40 }], 0)).toThrow('경유점');
    expect(chart.difficulties[0]!.notes[0]).toBe(note);
  });

  it('편집한 노트는 편집 JSON과 Unity v3에서 경유점을 보존한다', () => {
    const chart = newChart('편집', '', 'song.mp3', 8000);
    chart.keyMode = chart.lanes = 4;
    setKeyMode(4);
    const preset = applySlidePreset(hold, 'rect', step, map);
    if (!preset.ok) throw new Error(preset.reason);
    const edited = tryUpdate([hold], 1, { lane: preset.lane, slide_points: preset.points }).note;
    chart.difficulties[0]!.notes = [edited];
    const reloaded = chartFromJson(chartToJson(chart)).chart;
    expect(reloaded.difficulties[0]!.notes[0]).toEqual(edited);
    expect(exportUnity(reloaded)).toMatchObject({ format: 'four-key-unity.v3', difficulties: [{ notes: [{
      slide_points: [expect.objectContaining({ lane: 3, shape: 'rect', time_ms: expect.any(Number) })],
    }] }] });
  });

  it('사선·직각과 마지막 레인 꼬리를 같은 좌표로 그리거나 선택한다', () => {
    const path = slideGeometry(note, (tick, lane) => ({ x: lane * 30, y: tick / 10 }));
    expect(path).toMatchObject({
      vertices: [{ x: 30, y: 12 }, { x: 0, y: 72 }, { x: 0, y: 192 }, { x: 60, y: 192 }, { x: 60, y: 396 }],
      corners: [{ x: 0, y: 192 }],
      markers: [{ x: 0, y: 72 }, { x: 60, y: 192 }],
    });
    expect(hitSlide(path, 30, 192, 6, 6)).toBe('body');
    expect(hitSlide(path, 60, 396, 6, 6)).toBe('end');
    expect(hitSlide(path, 30, 300, 6, 6)).toBeNull();
    const layout = layoutFor(230, 4);
    const xOfTick = (tick: number) => 60 + tick / 10;
    const yOfLane = (lane: number) => layout.LANE_Y[lane] + layout.LANE_H / 2;
    expect(hitNote([note], xOfTick(3960), yOfLane(2), xOfTick, layout)).toEqual({ note, part: 'end' });
    expect(hitNote([note], xOfTick(2400), yOfLane(1), xOfTick, layout)).toBeNull();
    expect(movePatch(note, 1080, 600, 0, step, 0)).toEqual({ tick: 480, lane: note.lane });
    expect(movePatch(note, 1080, 600, 1, step, 0)).toEqual({ tick: 480, lane: 2 });
  });
});
