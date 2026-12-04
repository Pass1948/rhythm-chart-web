import { primaryRole } from '../analysis/candidateEvidence.ts';
import type { Candidate } from '../analysis/types.ts';
import { fourKeyHand, ticksPerBar, type ChartNote, type SlidePoint } from '../core/schema.ts';
import { isSlideLane } from '../core/slidePoints.ts';
import type { BpmMap, GridMap } from '../core/timing.ts';

const MIN_TAPS = 4;
const MAX_TAPS = 12;
const MAX_CHECKPOINTS = 4;
const MAX_REVERSALS = 2;
const CHECKPOINT_MS = 300;
const MAX_CHECKPOINT_GAP_MS = 750;
const TAIL_MS = 200;

type Attack = { note: ChartNote & { lane: SlidePoint['lane'] }; strength: number };
export type AbsorptionDraft = {
  note: ChartNote & { slide_points: SlidePoint[] };
  replaced: ChartNote[];
  absorbedTaps: ChartNote[];
  score: number;
};

function nearestTail(grid: GridMap, map: BpmMap, last: number, point: number): number {
  const threshold = map.tickToMs(point) + TAIL_MS;
  if (map.tickToMs(last) >= threshold) return last;
  const tick = map.msToTick(threshold);
  const entry = grid.entryAt(tick);
  const step = grid.stepAt(tick);
  const nextGrid = grid.entries.find(row => row.tick > tick)?.tick ?? Infinity;
  const rounded = step === null ? Math.ceil(tick) : entry.tick + Math.ceil((tick - entry.tick) / step) * step;
  return Math.min(nextGrid, rounded);
}

/** Find dense tap paths without making any change until the caller validates a whole slide or repeat batch. */
export function absorptionDrafts(
  tracks: readonly (readonly ChartNote[])[], map: BpmMap, grid: GridMap,
  evidence: (note: ChartNote) => Candidate | undefined, sectionKey: (tick: number) => number,
  canUse: (draft: AbsorptionDraft) => boolean,
): AbsorptionDraft[] {
  const beat = map.resolution;
  const ms = (tick: number) => map.tickToMs(tick);
  const drafts: AbsorptionDraft[] = [];
  for (const track of tracks) {
    for (const [start, first] of track.entries()) {
      const opening = evidence(first);
      if (!opening?.roles || !isSlideLane(first.lane)) continue;
      const head = { ...first, lane: first.lane };
      const role = primaryRole(opening.roles);
      const section = sectionKey(head.tick);
      const meter = map.entryAt(head.tick);
      const maxSpan = 2 * ticksPerBar(meter.beats_per_bar, meter.beat_unit);
      const run: Attack[] = [{ note: head, strength: opening.strength }];
      for (let i = start + 1; i < Math.min(track.length, start + MAX_TAPS); i++) {
        const attack = track[i]!;
        const prior = track[i - 1]!;
        const sound = evidence(attack);
        if (!sound?.roles || primaryRole(sound.roles) !== role || !isSlideLane(attack.lane) ||
            sectionKey(attack.tick) !== section || attack.tick - head.tick > maxSpan) break;
        const delta = Math.abs(attack.lane - Number(prior.lane));
        if (delta === 0 || delta > 2 || attack.tick - prior.tick > beat / 2 ||
            ms(attack.tick) - ms(prior.tick) >= CHECKPOINT_MS) break;
        run.push({ note: { ...attack, lane: attack.lane }, strength: sound.strength });
      }
      for (let length = MIN_TAPS; length <= run.length; length++) {
        const phrase = run.slice(0, length);
        const replaced = track.slice(start, start + length);
        const last = phrase.at(-1)!.note;
        const strengths = phrase.slice(1).map(a => a.strength).sort((a, b) => b - a);
        const upperThird = strengths[Math.ceil(strengths.length / 3) - 1]!;
        const firstHand = fourKeyHand(head.lane);
        const crosses = phrase.some(attack => fourKeyHand(attack.note.lane) !== firstHand);
        const selected = [0];
        const findPaths = (previousIndex: number, direction: number, turns: number, accentScore: number) => {
          const previous = phrase[previousIndex]!.note;
          if (selected.length > 1 && selected.length < length) {
            const tail = nearestTail(grid, map, last.tick, previous.tick);
            if (tail - head.tick <= maxSpan && sectionKey(tail - 1) === section) {
              const points = selected.slice(1).map((index): SlidePoint => {
                const { note, strength } = phrase[index]!;
                return { lane: note.lane, offset_tick: note.tick - head.tick, shape: strength >= 0.8 ? 'rect' : 'slant' };
              });
              const draft = {
                note: { ...head, type: 'hold' as const, length_tick: tail - head.tick, slide_points: points },
                replaced, absorbedTaps: replaced.filter((_, index) => !selected.includes(index)),
                score: 1.8 * points.length + accentScore + 0.28 * length + 0.4 * turns -
                  (crosses && points.every(point => fourKeyHand(point.lane) === firstHand) ? 2 : 0),
              };
              if (canUse(draft)) drafts.push(draft);
            }
          }
          if (selected.length > MAX_CHECKPOINTS) return;
          for (let i = previousIndex + 1; i < length; i++) {
            const { note, strength } = phrase[i]!;
            const gap = ms(note.tick) - ms(previous.tick);
            if (gap < CHECKPOINT_MS || gap > MAX_CHECKPOINT_GAP_MS ||
                (previousIndex !== 0 && note.tick - previous.tick < beat / 2)) continue;
            const delta = note.lane - previous.lane;
            if (!delta || Math.abs(delta) > 2) continue;
            const nextDirection = Math.sign(delta);
            const nextTurns = turns + Number(direction !== 0 && nextDirection !== direction);
            if (nextTurns > MAX_REVERSALS) continue;
            const onBeat = (note.tick - map.entryAt(note.tick).tick) % beat === 0;
            const gapFraction = (gap - CHECKPOINT_MS) / (MAX_CHECKPOINT_GAP_MS - CHECKPOINT_MS);
            selected.push(i);
            findPaths(i, nextDirection, nextTurns,
              accentScore + strength + 0.35 * Number(onBeat || strength >= upperThird) - 0.3 * gapFraction ** 2);
            selected.pop();
          }
        };
        findPaths(0, 0, 0, 0);
      }
    }
  }
  return drafts;
}
