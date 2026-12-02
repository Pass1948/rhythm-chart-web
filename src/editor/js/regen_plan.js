// 재생성의 대상과 공통 설정 변경 가능 여부를 계산한다. 채보와 생성 결과는 수정하지 않는다.
import { keyModeOf } from './edit_rules.js';

/** @typedef {import('../../core/schema.ts').ChartV2} ChartV2 */
/** @typedef {import('../../core/schema.ts').Difficulty} Difficulty */
/** @typedef {import('../../core/schema.ts').Timing} Timing */
/** @typedef {import('../../generate/types.ts').GenerateResult} GenerateResult */

const STANDARD_DIFFICULTIES = ['EASY', 'NORMAL', 'HARD'];

/**
 * 새 표준 난이도는 다음 표준 난이도 앞에 넣고, 그 외 이름은 목록 끝에 붙인다.
 * @param {Difficulty[]} difficulties
 * @param {string} targetName
 */
function insertionIndexFor(difficulties, targetName) {
  const order = STANDARD_DIFFICULTIES.indexOf(targetName);
  if (order === -1) return difficulties.length;
  let afterLastStandard = 0;
  for (const [index, { name }] of difficulties.entries()) {
    const existingOrder = STANDARD_DIFFICULTIES.indexOf(name);
    if (existingOrder > order) return index;
    if (existingOrder !== -1) afterLastStandard = index + 1;
  }
  return afterLastStandard;
}

/**
 * 4/4 기본값을 반영해 타이밍 필드의 실제 값을 비교한다.
 * @param {Timing} current
 * @param {Timing} generated
 */
function sameTiming(current, generated) {
  return current.resolution === generated.resolution &&
    current.bpm_map.length === generated.bpm_map.length &&
    current.bpm_map.every((entry, i) => {
      const next = generated.bpm_map[i];
      return entry.tick === next.tick && entry.bpm === next.bpm &&
        (entry.beats_per_bar ?? 4) === (next.beats_per_bar ?? 4) &&
        (entry.beat_unit ?? 4) === (next.beat_unit ?? 4);
    }) &&
    current.grid_map.length === generated.grid_map.length &&
    current.grid_map.every((entry, i) => {
      const next = generated.grid_map[i];
      return entry.tick === next.tick && entry.division === next.division;
    });
}

/**
 * 생성 설정의 난이도를 찾고, 다른 난이도에 노트가 있으면 키 모드와 타이밍을 보호한다.
 * @param {{ chart: ChartV2 | null, targetName: string, result: GenerateResult }} input
 * @returns {{ ok: false, reason: string } | { ok: true, mode: 'replace' | 'add', targetIndex: number, confirmText: string, preserveShared: boolean }}
 */
export function planRegenerate({ chart, targetName, result }) {
  const difficulties = chart?.difficulties ?? [];
  const existingIndex = difficulties.findIndex(({ name }) => name === targetName);
  const preserveShared = difficulties.some(({ notes }, i) => i !== existingIndex && notes.length > 0);
  const currentMode = keyModeOf(chart);
  const generatedMode = keyModeOf(result.chart);

  if (chart && preserveShared) {
    if (currentMode !== generatedMode) {
      return { ok: false, reason: `다른 난이도에 노트가 있어 ${currentMode}키 채보를 ${generatedMode}키로 바꿀 수 없습니다.` };
    }
    if (!sameTiming(chart.timing, result.chart.timing) || chart.song.audio_offset_ms !== result.chart.song.audio_offset_ms) {
      return { ok: false, reason: '다른 난이도에 노트가 있어 공통 타이밍이나 시작점이 달라지는 결과를 적용할 수 없습니다. 생성 격자를 현재 채보와 맞춰 주세요.' };
    }
  }

  const mode = existingIndex === -1 ? 'add' : 'replace';
  const targetIndex = mode === 'replace' ? existingIndex : insertionIndexFor(difficulties, targetName);
  let confirmText = mode === 'replace'
    ? `${targetName} 교체(기존 노트 ${difficulties[targetIndex].notes.length}개)`
    : `${targetName} 새 난이도 추가`;
  if (chart && currentMode !== generatedMode) confirmText += `\n채보 전체 키 모드가 ${currentMode}키 → ${generatedMode}키로 바뀝니다.`;
  return { ok: true, mode, targetIndex, confirmText, preserveShared };
}
