import type { ChartNote, SlidePoint } from './schema.ts';

export const SLIDE_PREVIEW_MESSAGE = '슬라이드 롱노트가 있는 난이도는 웹 미리보기에서 아직 재생할 수 없습니다.';
export const SLIDE_WINDOW_MS = 120;
// Unity의 단타 입력 후보 범위(Perfect~Bad).
const TAP_WINDOW_MS = 140;

export interface TimedSlidePoint {
  timeMs: number;
  lane: SlidePoint['lane'];
  shape: SlidePoint['shape'];
}

type ParsedPoint = Omit<TimedSlidePoint, 'timeMs'> & { time: number };

export function hasSlidePoints(notes: readonly { slide_points?: unknown }[]): boolean {
  return notes.some(({ slide_points }) => Array.isArray(slide_points) && slide_points.length > 0);
}

function isSlideLane(lane: unknown): lane is SlidePoint['lane'] {
  return lane === 0 || lane === 1 || lane === 2 || lane === 3;
}

export function readSlidePoints(
  raw: unknown, timeKey: 'offset_tick' | 'time_ms',
  { start, end, lane, allowField, allowPoints = true }: {
    start: number; end: number; lane: unknown; allowField: boolean; allowPoints?: boolean;
  },
): ParsedPoint[] | string {
  if (raw === undefined) return [];
  if (!allowField) return 'slide_points는 4키 롱노트에만 넣을 수 있습니다.';
  if (!Array.isArray(raw)) return 'slide_points는 배열이어야 합니다.';
  if (raw.length === 0) return [];
  if (!allowPoints) return '슬라이드 경유점에는 four-key-unity.v3 형식이 필요합니다.';
  if (!isSlideLane(lane)) return '슬라이드 롱노트의 시작 레인은 0~3이어야 합니다.';
  if (timeKey === 'time_ms') {
    if (!Number.isInteger(start) || !Number.isInteger(end)) return '슬라이드 롱노트의 시각과 길이는 정수 ms여야 합니다.';
    if (start < 0) return '슬라이드 롱노트가 음원 시작보다 앞에 있습니다.';
  }

  const points: ParsedPoint[] = [];
  let previousTime = start;
  let previousLane = lane;
  for (const [index, value] of raw.entries()) {
    const label = `슬라이드 경유점 ${index + 1}`;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return `${label}은 객체여야 합니다.`;
    const point = value as Record<string, unknown>;
    const time = point[timeKey];
    if (typeof time !== 'number' || !Number.isInteger(time)) return `${label}의 ${timeKey} 값은 정수여야 합니다.`;
    if (!(time > start && time < end)) return `${label}은 롱노트의 시작과 끝 사이에 있어야 합니다.`;
    if (time <= previousTime) return `${label}은 이전 경유점보다 뒤에 있어야 합니다.`;
    const { lane: targetLane, shape } = point;
    if (!isSlideLane(targetLane)) return `${label}의 레인은 0~3이어야 합니다.`;
    if (targetLane === previousLane) return `${label}의 레인이 이전 레인과 같습니다.`;
    if (shape !== 'slant' && shape !== 'rect') return `${label}의 형태는 slant 또는 rect여야 합니다.`;
    points.push({ time, lane: targetLane, shape });
    previousTime = time;
    previousLane = targetLane;
  }
  return points;
}

export function readEditSlidePoints(note: ChartNote, keyMode: number): ParsedPoint[] | string {
  return readSlidePoints(note.slide_points, 'offset_tick', {
    start: 0, end: note.length_tick ?? 0, lane: note.lane, allowField: keyMode === 4 && note.type === 'hold',
  });
}

export function toUnitySlidePoints(note: ChartNote, points: ParsedPoint[], toMs: (tick: number) => number) {
  const raw = points.map(({ time, lane, shape }) => ({ time_ms: toMs(note.tick + time), lane, shape }));
  const checked = readSlidePoints(raw, 'time_ms', {
    start: toMs(note.tick), end: toMs(note.tick + (note.length_tick ?? 0)), lane: note.lane, allowField: true,
  });
  return typeof checked === 'string' ? `밀리초로 반올림한 뒤 ${checked}` : raw;
}

interface OccupancyNote<T> {
  source: T;
  type: string;
  lane: number | string;
  start: number;
  end: number;
  points?: readonly TimedSlidePoint[];
}

/** 유지 구간과 전환 창을 레인별로 합쳐 슬라이드와 겹치는 노트 쌍을 찾는다. */
export function checkSlideOverlaps<T>(
  notes: OccupancyNote<T>[], onConflict: (slide: T, other: T) => void,
): void {
  if (!notes.some((note) => note.points?.length)) return;
  interface Span {
    index: number;
    start: number;
    end: number;
    inclusiveEnd: boolean;
  }
  const lanes: Span[][] = [[], [], [], []];
  notes.forEach(({ type, lane, start, end, points }, index) => {
    if (typeof lane !== 'number' || !lanes[lane]) return; // 연타는 기존 전체 레인 검사에서 처리한다.
    if (type === 'tap') {
      lanes[lane]!.push({ index, start: start - TAP_WINDOW_MS, end: start + TAP_WINDOW_MS, inclusiveEnd: true });
    } else if (type === 'hold') {
      let previous: TimedSlidePoint | undefined;
      for (const next of [...(points ?? []), undefined]) {
        const occupiedLane = previous?.lane ?? lane;
        lanes[occupiedLane]!.push({
          index,
          start: previous ? Math.max(start, previous.timeMs - SLIDE_WINDOW_MS) : start,
          end: next ? Math.min(end, next.timeMs + SLIDE_WINDOW_MS) : end,
          inclusiveEnd: next !== undefined || (previous !== undefined && previous.timeMs + SLIDE_WINDOW_MS >= end),
        });
        previous = next;
      }
    }
  });
  const reported = new Set<string>();
  for (const spans of lanes) {
    spans.sort((a, b) => a.start - b.start);
    let active: Span[] = [];
    for (const span of spans) {
      active = active.filter((other) => other.end > span.start || (other.inclusiveEnd && other.end === span.start));
      for (const other of active) {
        if (other.index === span.index) continue;
        const a = notes[other.index]!;
        const b = notes[span.index]!;
        if (!a.points?.length && !b.points?.length) continue;
        const key = `${Math.min(other.index, span.index)}:${Math.max(other.index, span.index)}`;
        if (reported.has(key)) continue;
        reported.add(key);
        if (a.points?.length) onConflict(a.source, b.source);
        else onConflict(b.source, a.source);
      }
      if (span.end > span.start || span.inclusiveEnd) active.push(span);
    }
  }
}
