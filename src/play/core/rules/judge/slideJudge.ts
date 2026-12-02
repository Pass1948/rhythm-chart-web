import { SLIDE_WINDOW_MS, type TimedSlidePoint } from '../../../../core/slidePoints';
import type { GameConfig } from '../../config/gameConfig';

const RELEASE_GAP_MS = 45;

// Unity RhythmSettings. Preview judge presets continue to apply to ordinary notes.
export const SLIDE_JUDGE: GameConfig['judge'] = {
  perfectMs: 45,
  greatMs: 95,
  goodMs: 120,
  badMs: 140,
  autoMissAfterMs: 180,
  holdTickSubdivision: 4,
  holdMinTickIntervalMs: 50,
  holdCompleteRatio: 0.7,
};

export function slideDeadline(point: TimedSlidePoint, endMs: number, releasedAtMs: number | null): number {
  return Math.min(endMs, point.timeMs + SLIDE_WINDOW_MS, releasedAtMs === null ? Infinity : releasedAtMs + RELEASE_GAP_MS);
}

export function canTransferSlide(
  point: TimedSlidePoint,
  endMs: number,
  timeMs: number,
  sourcePressed: boolean,
  releasedAtMs: number | null,
): boolean {
  return timeMs >= point.timeMs - SLIDE_WINDOW_MS
    && timeMs <= slideDeadline(point, endMs, releasedAtMs)
    && (releasedAtMs === null ? sourcePressed : timeMs >= releasedAtMs);
}
