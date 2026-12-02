import { describe, expect, it } from 'vitest';
import { chartFromJson, chartToJson, exportUnity, exportUnitySplit, newChart, sha256Hex, validateChart } from '../src/core/index.ts';
import { toLoaderJson, toPlayChart } from '../src/chartPlay/toPlayChart.ts';
import { parseChart } from '../src/play/core/chart/chartLoader.ts';
import { buildUnityBundle } from '../src/storage/unityBundle.ts';

function sample() {
  const chart = newChart('슬라이드', '', 'slide.mp3', 8000, 17);
  chart.keyMode = chart.lanes = 4;
  chart.song.decoder_delay_ms = -4;
  chart.timing.bpm_map.push({ tick: 1920, bpm: 150 });
  const hold = {
    id: 1, type: 'hold', lane: 0, tick: 960, length_tick: 3840,
    slide_points: [{ offset_tick: 960, lane: 2, shape: 'slant' }, { offset_tick: 2400, lane: 1, shape: 'rect' }],
  } as const;
  chart.difficulties = [
    { name: 'NORMAL', level: 3, notes: [{ ...hold, slide_points: hold.slide_points.map((p) => ({ ...p })) }] },
    { name: 'HARD', level: 5, notes: [{ id: 1, type: 'tap', lane: 3, tick: 960 }] },
  ];
  return chart;
}

describe('롱노트 슬라이드 JSON', () => {
  it('편집 JSON은 상대 틱을 보존하고 Unity 왕복은 BPM 경계와 두 보정값을 적용한 절대 ms를 보존한다', () => {
    const chart = sample();
    expect(chartFromJson(chartToJson(chart)).chart.difficulties).toEqual(chart.difficulties);
    const exported = exportUnity(chart);
    expect(exported.format).toBe('four-key-unity.v3');
    expect(exported.difficulties[0]!.notes).toEqual([{
      type: 'hold', lane: 0, time_ms: 513, duration_ms: 1700, count: 0,
      slide_points: [{ time_ms: 1013, lane: 2, shape: 'slant' }, { time_ms: 1613, lane: 1, shape: 'rect' }],
    }]);
    const reloaded = chartFromJson(JSON.stringify(exported));
    expect(reloaded.issues.filter((issue) => issue.level === 'error')).toEqual([]);
    expect(exportUnity(reloaded.chart).difficulties).toEqual(exported.difficulties);
  });

  it('분리본과 번들은 자기 난이도에 따라 버전을 선택한다', async () => {
    const chart = sample();
    const parts = exportUnitySplit(chart);
    expect(parts.map((p) => p.format)).toEqual(['four-key-unity.v3', 'four-key-unity.v2']);
    expect(exportUnity(chart, 'HARD')).toEqual(parts[1]);
    const bundle = await buildUnityBundle({ chart, audioBlob: new Blob(['audio']) });
    const manifest = JSON.parse(bundle.files.find((f) => f.name === 'manifest.json')!.data as string);
    for (const [index, name] of ['Normal', 'Hard'].entries()) {
      const file = bundle.files.find((f) => f.name === `chart_${name}.json`);
      expect(file?.data).toBe(JSON.stringify(parts[index], null, 2));
      const bytes = new TextEncoder().encode(file!.data as string);
      expect(manifest.files).toContainEqual({ name: file!.name, bytes: bytes.length, sha256: await sha256Hex(bytes) });
    }
  });

  it('v3 로더와 웹 미리보기는 슬라이드 경유점을 보존한다', () => {
    const unity = exportUnity(sample());
    const loaded = parseChart(toLoaderJson(unity, 'NORMAL').json);
    expect(loaded.ok && loaded.chart.difficulties.get('NORMAL')?.[0]?.slidePoints).toEqual([
      { timeMs: 1013, lane: 2, shape: 'slant' }, { timeMs: 1613, lane: 1, shape: 'rect' },
    ]);
    expect(toPlayChart(unity, 'NORMAL').notes[0]?.slidePoints).toEqual([
      { timeMs: 1013, lane: 2, shape: 'slant' }, { timeMs: 1613, lane: 1, shape: 'rect' },
    ]);
    expect(toPlayChart(unity, 'HARD').notes).toHaveLength(1);
    expect(parseChart({ ...unity, format: 'four-key-unity.v2' }).ok).toBe(false);
  });

  it('전환 창과 같은 레인의 단타 판정 창이 닿으면 오류를 낸다', () => {
    const chart = sample();
    // 탭 시각 753 + 140ms = 893 = 첫 전환 1013 - 120ms.
    chart.difficulties[0]!.notes.push({ id: 2, type: 'tap', lane: 2, tick: 1421 });
    expect(validateChart(chart).issues).toContainEqual(expect.objectContaining({
      level: 'error', code: 'slide_overlap', note_ids: [1, 2],
    }));
    expect(() => exportUnity(chart)).toThrow('같은 레인');
    const unity = exportUnity(sample());
    unity.difficulties[0]!.notes.push({ type: 'tap', lane: 2, time_ms: 753, duration_ms: 0, count: 0 });
    expect(() => toPlayChart(unity, 'NORMAL')).toThrow('전환 창');
  });

  it('전환 후 출발 레인과 사선의 중간 레인은 점유하지 않는다', () => {
    const chart = sample();
    chart.difficulties[0]!.notes.push(
      { id: 2, type: 'tap', lane: 0, tick: 2688 },
      { id: 3, type: 'tap', lane: 1, tick: 1920 },
    );
    expect(validateChart(chart).issues.some(({ code }) => code === 'slide_overlap')).toBe(false);
    expect(parseChart(exportUnity(chart)).ok).toBe(true);
  });

  it('빈 배열은 필드가 없는 일반 롱노트와 같은 Unity 바이트를 낸다', () => {
    const chart = sample();
    const hold = chart.difficulties[0]!.notes[0]!;
    delete hold.slide_points;
    const withoutPoints = JSON.stringify(exportUnity(chart), null, 2);
    hold.slide_points = [];
    expect(JSON.stringify(exportUnity(chart), null, 2)).toBe(withoutPoints);
    expect(toPlayChart(exportUnity(chart), 'NORMAL').notes).toHaveLength(1);
  });

  it('정수 틱이 반올림 뒤 헤드와 겹치면 오류를 낸다', () => {
    const chart = sample();
    chart.timing.bpm_map[0]!.bpm = 240;
    const hold = chart.difficulties[0]!.notes[0]!;
    hold.slide_points![0]!.offset_tick = 1;
    expect(validateChart(chart).issues).toContainEqual(expect.objectContaining({ level: 'error', code: 'slide_time' }));
    expect(() => exportUnity(chart)).toThrow('반올림');
  });

  it('260/240/120ms와 정확히 일치하는 간격에도 경고를 낸다', () => {
    const chart = sample();
    chart.timing.bpm_map.pop();
    const hold = chart.difficulties[0]!.notes[0]!;
    hold.length_tick = 1190;
    hold.slide_points![0]!.offset_tick = 499;
    hold.slide_points![1]!.offset_tick = 960;
    const warnings = validateChart(chart).issues.filter(({ code }) => code === 'slide_window');
    expect(warnings).toHaveLength(3);
    expect(warnings.map(({ message }) => message.match(/\d+ms/)?.[0])).toEqual(['260ms', '240ms', '120ms']);
  });

  it.each([
    null, {}, [null], [{ offset_tick: 960, lane: 4, shape: 'rect' }],
    [{ offset_tick: 960, lane: 2, shape: 'curve' }],
    [{ offset_tick: 960, lane: 0, shape: 'rect' }],
    [{ offset_tick: 3840, lane: 2, shape: 'slant' }],
    [{ offset_tick: 960, lane: 2, shape: 'rect' }, { offset_tick: 960, lane: 3, shape: 'slant' }],
  ].map((points) => ({ points })))('잘못된 경유점(%j)은 편집 검증 오류다', ({ points }) => {
    const chart = sample();
    Reflect.set(chart.difficulties[0]!.notes[0]!, 'slide_points', points);
    expect(validateChart(chart).issues).toContainEqual(expect.objectContaining({ level: 'error', code: 'slide_points' }));
  });

  it.each(['2키 hold', '4키 tap', '4키 burst'])('%s의 slide_points 필드 사용을 거절한다', (kind) => {
    const chart = sample();
    const note = chart.difficulties[0]!.notes[0]!;
    if (kind === '2키 hold') chart.keyMode = chart.lanes = 2;
    note.type = kind.split(' ')[1]!;
    expect(validateChart(chart).issues).toContainEqual(expect.objectContaining({ level: 'error', code: 'slide_points' }));
  });
});
