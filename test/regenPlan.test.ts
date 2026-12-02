import { afterEach, describe, expect, it, vi } from 'vitest';
import { newChart } from '../src/core/schema.ts';
import type { ChartV2 } from '../src/core/schema.ts';
import type { GenerateResult } from '../src/generate/types.ts';
// @ts-expect-error 편집기 JS 모듈
import { generate, TRACK } from '../src/editor/js/actions.js';
// @ts-expect-error 편집기 JS 모듈
import { keyBadgeText } from '../src/editor/js/edit_rules.js';
// @ts-expect-error 편집기 JS 모듈
import { planRegenerate } from '../src/editor/js/regen_plan.js';
// @ts-expect-error 편집기 JS 모듈
import { S, setChart, undo } from '../src/editor/js/state.js';
// @ts-expect-error 로컬 API JS 모듈
import { api } from '../src/app/localApi.js';

function chartWithDifficulties() {
  const chart = newChart();
  chart.keyMode = chart.lanes = 4;
  chart.difficulties = ['EASY', 'NORMAL', 'HARD'].map((name, i) => ({
    name, level: i + 1, notes: [{ id: i + 1, type: 'tap', lane: 0, tick: 480 * (i + 1) }],
  }));
  chart.sections = [{ tick: 480, name: '첫 구간', kind: 'section' }];
  chart.meta = { editor_version: 'old', label: { text: '보존할 값' } };
  return chart;
}

function resultFor(name: string): GenerateResult {
  const chart = newChart();
  chart.keyMode = chart.lanes = 4;
  const notes = [{ id: 9, type: 'tap', lane: 3, tick: 1920 }];
  const difficulty = { name, level: 0, notes };
  chart.difficulties = [difficulty];
  return {
    chart, difficulty, notes,
    timing: { ...chart.timing, audio_offset_ms: 0, source: 'auto' },
    stats: { total: 1, tap: 1, hold: 0, tap_percent: 100, hold_percent: 0 },
    validation: { error_count: 0, warning_count: 0, items: [] },
    messages: [], options_used: { difficulty: name },
  };
}

describe('재생성 계획', () => {
  it('빠진 EASY는 NORMAL 앞에, 표준 이름 밖 난이도는 목록 끝에 추가한다', () => {
    const chart = chartWithDifficulties();
    chart.difficulties.shift();
    expect(planRegenerate({ chart, targetName: 'EASY', result: resultFor('EASY') })).toMatchObject({
      ok: true, mode: 'add', targetIndex: 0, confirmText: 'EASY 새 난이도 추가',
    });
    expect(planRegenerate({ chart, targetName: 'CUSTOM', result: resultFor('CUSTOM') })).toMatchObject({
      ok: true, mode: 'add', targetIndex: 2, confirmText: 'CUSTOM 새 난이도 추가',
    });
  });

  it('다른 난이도가 비어 있으면 공통 설정 변경을 허용하고 2키 → 4키 변환을 안내한다', () => {
    const chart = chartWithDifficulties();
    delete chart.keyMode;
    chart.lanes = 2;
    chart.difficulties[0]!.notes = [];
    chart.difficulties[2]!.notes = [];
    const result = resultFor('NORMAL');
    result.chart.song.audio_offset_ms = 30;
    const plan = planRegenerate({ chart, targetName: 'NORMAL', result });
    expect(plan).toMatchObject({ ok: true, preserveShared: false });
    expect(plan.confirmText).toContain('2키 → 4키');
  });

  it.each(['BPM', '격자', 'offset'] as const)('다른 난이도에 노트가 있으면 %s 변경을 막는다', (field) => {
    const chart = chartWithDifficulties();
    const result = resultFor('NORMAL');
    if (field === 'BPM') result.chart.timing.bpm_map[0]!.bpm = 124;
    if (field === '격자') result.chart.timing.grid_map[0]!.division = 8;
    if (field === 'offset') result.chart.song.audio_offset_ms = 30;
    const plan = planRegenerate({ chart, targetName: 'NORMAL', result });
    expect(plan.ok).toBe(false);
    expect(plan.reason).toMatch(/타이밍|시작점/);
  });

  it('타이밍 속성 순서와 기본 4/4의 명시 여부만 달라지면 허용한다', () => {
    const chart = chartWithDifficulties();
    const { resolution, grid_map } = chart.timing;
    chart.timing = { grid_map, bpm_map: [{ bpm: 120, tick: 0 }], resolution };
    expect(planRegenerate({ chart, targetName: 'NORMAL', result: resultFor('NORMAL') }).ok).toBe(true);
  });
});

describe('생성 버튼과 난이도 상태', () => {
  function start(chart: ChartV2, targetName: string, accepted = true) {
    setChart(chart);
    S.song = 'song';
    S.analysis = {};
    S.diffIndex = 1;
    S.dirty = false;
    S.history.clear();
    const inputs: Record<string, string> = { difficulty: targetName, density: '55', holdAmount: '0', fkSim: '0', gridTolerance: 'strict' };
    vi.stubGlobal('document', { getElementById: (id: string) => ({ value: inputs[id] ?? '' }) });
    const confirm = vi.fn(() => accepted);
    vi.stubGlobal('confirm', confirm);
    const result = resultFor(targetName);
    vi.spyOn(api, 'generate').mockResolvedValue(result);
    return { confirm, result };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    TRACK.generate.view(Number.POSITIVE_INFINITY);
  });

  it('NORMAL만 교체하고 나머지 난이도, 구간, 메타 정보를 보존한다', async () => {
    const chart = chartWithDifficulties();
    const old = structuredClone(chart);
    const { result } = start(chart, 'NORMAL');
    await generate();
    expect(chart.difficulties).toEqual([old.difficulties[0], result.difficulty, old.difficulties[2]]);
    expect(chart.sections).toEqual(old.sections);
    expect(chart.meta).toEqual(old.meta);
    expect(undo()).toBe(true);
    expect(chart).toEqual(old);
  });

  it('편집기에서 NORMAL을 보는 중에도 확인창이 가리키는 EASY만 교체한다', async () => {
    const chart = chartWithDifficulties();
    const { confirm, result } = start(chart, 'EASY');
    const normal = chart.difficulties[1];
    await generate();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('EASY 교체(기존 노트 1개)'));
    expect(chart.difficulties[0]).toEqual(result.difficulty);
    expect(chart.difficulties[1]).toBe(normal);
    expect(S.diffIndex).toBe(0);
  });

  it('다른 난이도에 노트가 있는 2키 채보는 확인 없이 중단하고 편집 상태를 보존한다', async () => {
    const chart = chartWithDifficulties();
    chart.lanes = 2;
    delete chart.keyMode;
    const old = structuredClone(chart);
    const { confirm } = start(chart, 'NORMAL');
    await generate();
    expect(confirm).not.toHaveBeenCalled();
    expect(chart).toEqual(old);
    expect(S.diffIndex).toBe(1);
    expect(S.dirty).toBe(false);
    expect(S.history.canUndo).toBe(false);
    expect(TRACK.generate.isRunning()).toBe(false);
  });

  it('빈 2키 채보에 EASY를 추가하고 공통 설정과 키 모드를 갱신한다', async () => {
    const chart = newChart();
    const old = structuredClone(chart);
    const { confirm, result } = start(chart, 'EASY');
    S.diffIndex = 0;
    result.chart.song.audio_offset_ms = 30;
    result.chart.timing.grid_map[0]!.division = 4;
    await generate();
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/EASY 새 난이도 추가\s+채보 전체 키 모드가 2키 → 4키/));
    expect(chart.difficulties).toEqual([result.difficulty, old.difficulties[0]]);
    expect(chart.song.audio_offset_ms).toBe(30);
    expect(chart.timing).toEqual(result.chart.timing);
    expect(chart.meta).toEqual(result.chart.meta);
    expect(keyBadgeText(chart)).toBe('4 KEY');
    expect(S.diffIndex).toBe(0);
    expect(undo()).toBe(true);
    expect(chart).toEqual(old);
    expect(keyBadgeText(chart)).toBe('2 KEY');
  });

  it('새 난이도 추가 확인을 취소하면 채보와 이력을 유지한다', async () => {
    const chart = chartWithDifficulties();
    chart.difficulties.shift();
    const old = structuredClone(chart);
    const { confirm } = start(chart, 'EASY', false);
    await generate();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('EASY 새 난이도 추가'));
    expect(chart).toEqual(old);
    expect(S.history.canUndo).toBe(false);
  });
});

it.each([
  [{ keyMode: 4 }, '4 KEY'],
  [{ keyMode: 2 }, '2 KEY'],
  [{}, '2 KEY'],
  [null, ''],
])('채보 키 모드 배지 %j는 %s를 표시한다', (chart, text) => {
  expect(keyBadgeText(chart)).toBe(text);
});
