import type { ChartNote, LaneIndex } from './core/chart/types';

export const SLIDE_SEGMENTS = 32;

interface SlideSample {
  timeMs: number;
  fromLane: LaneIndex;
  toLane: LaneIndex;
  depthLane: LaneIndex;
  mix: number;
  joint?: boolean;
  cap?: boolean;
  arrival?: boolean;
}

function sampleOnSegment(note: ChartNote, timeMs: number, nextIndex: number): SlideSample {
  const previous = note.slidePoints?.[nextIndex - 1];
  const next = note.slidePoints?.[nextIndex];
  const fromLane = previous?.lane ?? (note.lane as LaneIndex);
  const depthLane = previous?.shape === 'rect'
    ? note.slidePoints?.[nextIndex - 2]?.lane ?? (note.lane as LaneIndex)
    : fromLane;
  const toLane = next?.shape === 'slant' ? next.lane : fromLane;
  const start = previous?.timeMs ?? note.timeMs;
  const end = next?.timeMs ?? note.timeMs + note.durationMs;
  const mix = Math.min(1, Math.max(0, (timeMs - start) / (end - start)));
  return { timeMs, fromLane, toLane, depthLane, mix };
}

// The blend depends only on the chart time. In a right-angle leg it stays in
// the source lane until the horizontal connection at the marker time.
export function slidePositionAt(note: ChartNote, timeMs: number): SlideSample {
  const points = note.slidePoints ?? [];
  const index = points.findIndex((point) => point.timeMs > timeMs);
  return sampleOnSegment(note, timeMs, index < 0 ? points.length : index);
}

export function slidePath(note: ChartNote, nearMs: number, farMs: number): SlideSample[] {
  const tailMs = note.timeMs + note.durationMs;
  const start = Math.max(nearMs, note.timeMs);
  const end = Math.min(farMs, tailMs);
  if (start > end) return [];
  const markers = note.slidePoints ?? [];
  const step = note.durationMs / SLIDE_SEGMENTS;
  const times = new Set([start, end]);
  for (const point of markers) {
    if (point.timeMs > end) break;
    if (point.timeMs >= start) times.add(point.timeMs);
  }
  for (let i = 1; i < SLIDE_SEGMENTS; i += 1) {
    const time = note.timeMs + i * step;
    if (time > start && time < end) times.add(time);
  }
  const path: SlideSample[] = [];
  let markerIndex = 0;
  for (const time of [...times].sort((a, b) => a - b)) {
    while (markerIndex < markers.length && markers[markerIndex]!.timeMs <= time) {
      markerIndex += 1;
    }
    const at = sampleOnSegment(note, time, markerIndex);
    const marker = markers[markerIndex - 1];
    if (marker?.timeMs === time && marker.shape === 'rect') {
      const lane = at.depthLane;
      path.push({ timeMs: time, fromLane: lane, toLane: lane, depthLane: lane, mix: 0, joint: true });
      at.joint = true;
    }
    if (marker?.timeMs === time) at.arrival = true;
    if (time === note.timeMs || time === tailMs) at.cap = true;
    path.push(at);
  }
  return path;
}

interface SlidePose { x: number; y: number; scale: number; alpha: number }

export function projectSlideSample(sample: SlideSample, project: (lane: LaneIndex, timeMs: number) => SlidePose): SlidePose {
  const { fromLane, toLane, depthLane, timeMs, mix } = sample;
  const from = project(fromLane, timeMs);
  const to = fromLane === toLane ? from : project(toLane, timeMs);
  const depth = depthLane === fromLane ? from : project(depthLane, timeMs);
  return {
    x: from.x + (to.x - from.x) * mix,
    y: depth.y + (to.y - depth.y) * mix,
    scale: from.scale + (to.scale - from.scale) * mix,
    alpha: from.alpha + (to.alpha - from.alpha) * mix,
  };
}
