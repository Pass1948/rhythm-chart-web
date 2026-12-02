import type { ChartNote, SlidePoint } from '../../core/schema.ts';
import { SLIDE_WINDOW_MS } from '../../core/slidePoints.ts';

type PointsResult = { ok: true; points: SlidePoint[] } | { ok: false; reason: string };
type SlideLane = SlidePoint['lane'];
const LANES = [0, 1, 2, 3] as const;
const FIRST_POINT_GAP_MS = 261;
const POINT_GAP_MS = 400;
const TAIL_GAP_MS = SLIDE_WINDOW_MS + 1;

export const SLIDE_PRESETS = [
  ['leftRight', '사선 좌→우'],
  ['rightLeft', '사선 우→좌'],
  ['zigzag', 'Z형(반전 2회)'],
  ['rect', '직각 전환'],
] as const;
type Preset = typeof SLIDE_PRESETS[number][0];

/** 잘못된 편집 JSON은 검증 목록에서 확인하고 패널에서 경유점을 초기화할 수 있다. */
export function editableSlidePoints(note: ChartNote): SlidePoint[] | null {
  const points = note.slide_points;
  if (points === undefined) return [];
  if (!Array.isArray(points) || points.some((p) => !p || !Number.isInteger(p.offset_tick) ||
    !LANES.includes(p.lane) || (p.shape !== 'slant' && p.shape !== 'rect'))) return null;
  return points;
}

const byOffset = (a: SlidePoint, b: SlidePoint) => a.offset_tick - b.offset_tick;
const gridUnit = (step: number) => step || 1;
const invalidPoints = '경유점 형식이 올바르지 않습니다. 경유점을 모두 삭제한 뒤 다시 입력해 주세요.';

export function slidePlacementReason(note: ChartNote, keyMode: number): string {
  if (note.slide_points === undefined) return '';
  if (keyMode !== 4 || note.type !== 'hold') return '슬라이드 경유점은 4키 롱노트에만 둘 수 있습니다.';
  if (Array.isArray(note.slide_points) && note.slide_points.some((p) => p && !LANES.includes(p.lane))) {
    return '슬라이드 경유점이 레인 0~3 밖으로 나갈 수 없습니다.';
  }
  const points = editableSlidePoints(note);
  if (!points) return invalidPoints;
  if (points.some((p) => p.offset_tick <= 0 || p.offset_tick >= (note.length_tick ?? 0))) {
    return '슬라이드 경유점이 시작이나 꼬리에 닿거나 범위를 벗어납니다. 경유점을 먼저 옮기거나 삭제해 주세요.';
  }
  return '';
}

export function editSlidePoint(
  note: ChartNote, index: number, patch: Partial<SlidePoint> | null, step: number,
): PointsResult {
  const points = editableSlidePoints(note);
  const old = points?.[index];
  if (!points || !old) return { ok: false, reason: invalidPoints };
  if (!patch) return { ok: true, points: points.filter((_, i) => i !== index).sort(byOffset) };

  const point = { ...old, ...patch };
  const insideHold = (offset: number) => offset > 0 && offset < (note.length_tick ?? 0);
  if (!insideHold(point.offset_tick)) {
    return { ok: false, reason: '경유점 시간은 롱노트 시작과 꼬리 사이여야 합니다.' };
  }
  const unit = gridUnit(step);
  if (point.offset_tick !== old.offset_tick) {
    point.offset_tick = Math.round((note.tick + point.offset_tick) / unit) * unit - note.tick;
  }
  if (!insideHold(point.offset_tick)) {
    return { ok: false, reason: '경유점은 격자에 맞춘 뒤에도 롱노트 시작과 꼬리 사이에 있어야 합니다.' };
  }
  if (points.some((p, i) => i !== index && p.offset_tick === point.offset_tick)) {
    return { ok: false, reason: '같은 위치에는 경유점을 하나만 둘 수 있습니다.' };
  }
  return { ok: true, points: points.map((p, i) => i === index ? point : p).sort(byOffset) };
}

export function addSlidePoint(note: ChartNote, step: number): PointsResult {
  const points = editableSlidePoints(note);
  if (!points) return { ok: false, reason: invalidPoints };
  const ordered = [...points].sort(byOffset);
  const unit = gridUnit(step);
  const boundaries = [{ offset_tick: 0, lane: note.lane }, ...ordered, { offset_tick: note.length_tick ?? 0, lane: undefined }];
  let best: SlidePoint | undefined;
  let widest = 0;
  for (let i = 1; i < boundaries.length; i++) {
    const before = boundaries[i - 1]!;
    const after = boundaries[i]!;
    const low = note.tick + before.offset_tick;
    const high = note.tick + after.offset_tick;
    const first = Math.floor(low / unit) + 1;
    const last = Math.ceil(high / unit) - 1;
    if (first > last || high - low <= widest) continue;
    const cell = Math.max(first, Math.min(last, Math.round((low + high) / (2 * unit))));
    const lane = LANES.find((lane) => lane !== before.lane && lane !== after.lane)!;
    best = { offset_tick: cell * unit - note.tick, lane, shape: 'slant' };
    widest = high - low;
  }
  if (!best) return { ok: false, reason: '경유점을 놓을 격자가 없습니다. 롱노트를 늘리거나 격자를 더 잘게 설정해 주세요.' };
  return { ok: true, points: [...ordered, best].sort(byOffset) };
}

type TimingMap = {
  tickToAudioMs(tick: number): number;
  audioMsToTick(ms: number): number;
};

export function applySlidePreset(
  note: ChartNote, preset: Preset, step: number, map: TimingMap,
): { ok: true; lane: SlideLane; points: SlidePoint[] } | { ok: false; reason: string } {
  if (note.type !== 'hold' || !note.length_tick || !LANES.some((lane) => lane === note.lane)) {
    return { ok: false, reason: '4키 롱노트를 선택해 주세요.' };
  }
  const lane = preset === 'leftRight' ? 0 : preset === 'rightLeft' ? 3
    : preset === 'zigzag' ? (Number(note.lane) < 2 ? 0 : 3) : note.lane as SlideLane;
  const opposite = lane < 2 ? 3 : 0;
  const targets = preset === 'zigzag' ? [opposite, lane, opposite] as const : [opposite] as const;
  const unit = gridUnit(step);
  const startMs = map.tickToAudioMs(note.tick);
  const tailMs = map.tickToAudioMs(note.tick + note.length_tick);
  const latest: number[] = [];
  // 뒤에서부터 각 점이 놓일 수 있는 가장 늦은 칸을 잡아 뒤쪽 점과 꼬리의 여유를 확보한다.
  let deadline = tailMs - TAIL_GAP_MS;
  for (let i = targets.length - 1; i >= 0; i--) {
    const cell = Math.floor(map.audioMsToTick(deadline) / unit);
    latest[i] = cell;
    deadline = map.tickToAudioMs(cell * unit) - POINT_GAP_MS;
  }
  let earliestMs = startMs + FIRST_POINT_GAP_MS;
  const points: SlidePoint[] = [];
  for (const [index, target] of targets.entries()) {
    const earliest = Math.ceil(map.audioMsToTick(earliestMs) / unit);
    if (earliest > latest[index]!) {
      const gap = targets.length > 1 ? ', 점 사이 400ms' : '';
      return { ok: false, reason: `현재 길이와 격자로는 첫 점까지 261ms${gap}, 꼬리까지 121ms의 여유를 확보할 수 없습니다. 롱노트를 늘리거나 격자를 더 잘게 설정해 주세요.` };
    }
    const idealMs = startMs + (tailMs - startMs) * (index + 1) / (targets.length + 1);
    const ideal = Math.round(map.audioMsToTick(idealMs) / unit);
    const tick = Math.max(earliest, Math.min(latest[index]!, ideal)) * unit;
    points.push({ offset_tick: tick - note.tick, lane: target, shape: preset === 'rect' ? 'rect' : 'slant' });
    earliestMs = map.tickToAudioMs(tick) + POINT_GAP_MS;
  }
  return { ok: true, lane, points };
}

type Position = { x: number; y: number };
type SlideGeometry = { vertices: Position[]; corners: Position[]; markers: Position[] };

/** 두 타임라인은 같은 경로를 각자의 시간축으로 투영한다. */
export function slideGeometry(note: ChartNote, project: (tick: number, lane: number) => Position): SlideGeometry | null {
  const points = editableSlidePoints(note);
  if (note.type !== 'hold' || !points?.length || typeof note.lane !== 'number') return null;
  const tail = note.length_tick ?? 0;
  const vertices = [project(note.tick, note.lane)];
  const corners: Position[] = [];
  const markers: Position[] = [];
  let lane = note.lane;
  let previousOffset = 0;
  for (const point of points) {
    if (!(point.offset_tick > previousOffset && point.offset_tick < tail)) return null;
    const tick = note.tick + point.offset_tick;
    if (point.shape === 'rect') {
      const corner = project(tick, lane);
      corners.push(corner);
      vertices.push(corner);
    }
    const marker = project(tick, point.lane);
    markers.push(marker);
    vertices.push(marker);
    previousOffset = point.offset_tick;
    lane = point.lane;
  }
  vertices.push(project(note.tick + tail, lane));
  return { vertices, corners, markers };
}

export function hitSlide(
  path: SlideGeometry | null, x: number, y: number, bodyRadius: number, handleRadius: number,
): 'start' | 'end' | 'body' | null {
  if (!path) return null;
  const { vertices } = path;
  const first = vertices[0]!;
  const last = vertices[vertices.length - 1]!;
  const fromStart = Math.hypot(x - first.x, y - first.y);
  const fromEnd = Math.hypot(x - last.x, y - last.y);
  if (Math.min(fromStart, fromEnd) <= handleRadius) return fromStart <= fromEnd ? 'start' : 'end';
  for (let i = 1; i < vertices.length; i++) {
    const a = vertices[i - 1]!;
    const b = vertices[i]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSquared = dx * dx + dy * dy;
    const ratio = lengthSquared ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / lengthSquared)) : 0;
    if (Math.hypot(x - a.x - ratio * dx, y - a.y - ratio * dy) <= bodyRadius) return 'body';
  }
  return null;
}
