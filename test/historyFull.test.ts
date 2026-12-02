import { beforeEach, expect, it } from 'vitest';
import { newChart } from '../src/core/schema.ts';
// @ts-expect-error 편집기 JS 모듈
import { S, applyKeyMode, commit, keyMode, notes, on, redo, restore, setChart, snapshot, undo } from '../src/editor/js/state.js';

const tap = { id: 1, type: 'tap', lane: 1, tick: 480 };
const hold = { id: 2, type: 'hold', lane: 0, tick: 960, length_tick: 960,
  slide_points: [{ offset_tick: 480, lane: 1 as const, shape: 'slant' as const }] };

function start() {
  const chart = newChart();
  chart.difficulties = [
    { name: 'EASY', level: 1, notes: [{ ...tap }] },
    { name: 'NORMAL', level: 2, notes: [structuredClone(hold)] },
    { name: 'HARD', level: 3, notes: [] },
  ];
  chart.sections = [{ tick: 0, name: '도입', kind: 'section' }];
  chart.meta = { note_rules: { hold: '기존 규칙' } };
  setChart(chart);
  return chart;
}

beforeEach(() => S.history.clear());

it('전체 스냅샷은 중첩 노트와 공통 설정을 복원하고 기록된 난이도로 이동한다', () => {
  const chart = start();
  const old = structuredClone(chart);
  const full = snapshot(true, 'NORMAL');
  expect(JSON.parse(full)).toMatchObject({ diffIndex: 0, target: 'NORMAL' });
  chart.difficulties[1]!.notes[0]!.slide_points![0]!.lane = 0;
  chart.difficulties.splice(0, 1);
  chart.timing.bpm_map[0]!.bpm = 160;
  chart.song.audio_offset_ms = 100;
  chart.sections.length = 0;
  chart.meta.note_rules!.hold = '새 규칙';
  applyKeyMode(chart, 4);
  restore(full);
  expect(chart).toEqual(old);
  expect(S.diffIndex).toBe(1);
  expect(S.map.tickToAudioMs(960)).toBeCloseTo(500);
});

it('일반 스냅샷은 기존 형식을 유지하고 구형 기록을 복원한다', () => {
  const chart = start();
  const other = chart.difficulties[1];
  const { timing, sections } = chart;
  expect(JSON.parse(snapshot())).toEqual({ notes: [tap], timing, offset: 0, sections, keyMode: 2 });
  restore(JSON.stringify({ notes: [{ ...tap, tick: 960 }], timing, offset: 10, sections }));
  expect(notes()).toEqual([{ ...tap, tick: 960 }]);
  expect(chart.difficulties[1]).toBe(other);
  expect(S.diffIndex).toBe(0);
  expect(keyMode()).toBe(2);
});

it('다른 난이도로 이동한 뒤에도 undo/redo가 재생성 대상과 상태줄을 갱신한다', () => {
  const chart = start();
  const messages: string[] = [];
  on('status', ({ text }: { text: string }) => messages.push(text));
  const before = snapshot(true, 'NORMAL');
  const newNote = { ...tap, lane: 3, tick: 1920 };
  chart.difficulties[1]!.notes = [newNote];
  applyKeyMode(chart, 4);
  commit(before);
  expect(S.history.peekUndo()).toBe(before);

  S.diffIndex = 2;
  expect(undo()).toBe(true);
  expect(S.diffIndex).toBe(1);
  expect(notes()).toEqual([hold]);
  expect(keyMode()).toBe(2);
  expect(messages.at(-1)).toMatch(/NORMAL.*되돌렸/);
  expect(JSON.parse(S.history.peekRedo()).target).toBe('NORMAL');

  S.diffIndex = 0;
  expect(redo()).toBe(true);
  expect(S.diffIndex).toBe(1);
  expect(notes()).toEqual([newNote]);
  expect(keyMode()).toBe(4);
  expect(messages.at(-1)).toMatch(/NORMAL.*다시/);
  expect(undo()).toBe(true);
  expect(notes()).toEqual([hold]);
});

it('추가된 난이도를 undo로 제거하면 이전 선택으로 돌아가고 redo는 추가 대상을 연다', () => {
  const chart = start();
  S.diffIndex = 1;
  const before = snapshot(true, 'CUSTOM');
  chart.difficulties.push({ name: 'CUSTOM', level: 0, notes: [] });
  S.diffIndex = 3;
  commit(before);
  expect(undo()).toBe(true);
  expect(chart.difficulties.map((d) => d.name)).toEqual(['EASY', 'NORMAL', 'HARD']);
  expect(S.diffIndex).toBe(1);
  expect(redo()).toBe(true);
  expect(chart.difficulties[S.diffIndex]?.name).toBe('CUSTOM');
});
