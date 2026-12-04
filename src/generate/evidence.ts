import { candidateSustainMs, primaryRole } from '../analysis/candidateEvidence.ts';
import type { RoleScores } from '../analysis/types.ts';
import type { BpmMap } from '../core/timing.ts';
import type { SnappedCandidate } from './types.ts';
import type { ThumbRules } from './rules.ts';

const PHRASE_BARS = 4;
export const ONSET_WINDOW_MS = 30;
export const ONSET_STRENGTH = 1 / 3;
export const GLIITCH_ONSET_STRENGTH = 0.25;
export const TIME_EPSILON_MS = 1e-9;

type Role = keyof RoleScores;
type EvidenceDrop = 'secondary_role' | 'phrase_rest';

export interface MusicalEvidence {
  chordThreshold: number;
  highAccentThreshold: number;
  sectionOf: ReadonlyMap<number, number>;
  rests: { start: number; end: number }[];
}

export function compareCandidatePriority(a: SnappedCandidate, b: SnappedCandidate): number {
  return (b.priority ?? b.strength) - (a.priority ?? a.strength) || a.tick - b.tick;
}

export function applyMusicalEvidence(
  candidates: Map<number, SnappedCandidate>, map: BpmMap, difficulty: string,
  report: (code: EvidenceDrop, tick: number) => void,
): MusicalEvidence {
  const sections = new Map<number, Record<Role, number>>();
  const supported = [...candidates.values()].sort((a, b) => a.tick - b.tick);
  const boundaries = map.barLines(supported.at(-1)?.tick ?? 0)
    .filter(([, bar]) => (bar - 1) % PHRASE_BARS === 0).map(([tick]) => tick);
  const sectionOf = new Map<number, number>();
  let section = 0;
  for (const c of supported) {
    while (section + 1 < boundaries.length && boundaries[section + 1]! <= c.tick) section++;
    sectionOf.set(c.tick, section);
    if (!c.roles) continue;
    const totals = sections.get(section) ?? { perc: 0, harm: 0, vocal: 0 };
    const role = primaryRole(c.roles);
    totals[role] += c.strength * c.roles[role];
    sections.set(section, totals);
  }

  for (const c of supported) {
    const totals = sections.get(sectionOf.get(c.tick)!);
    if (!c.roles || !totals) continue;
    const followsMainSound = primaryRole(c.roles) === primaryRole(totals);
    if (difficulty === 'EASY' && !followsMainSound) {
      candidates.delete(c.tick);
      report('secondary_role', c.tick);
    } else if (followsMainSound) {
      // Lead with the main sound when attacks are comparable, while keeping stronger accents.
      c.priority = c.strength * (difficulty === 'NORMAL' ? 1.25 : 1.15);
    }
  }

  const rests: MusicalEvidence['rests'] = [];
  const restTicks = difficulty === 'NORMAL' ? map.resolution : difficulty === 'HARD' ? map.resolution / 2 : 0;
  if (restTicks) {
    for (let i = 1; i < supported.length; i++) {
      const previous = supported[i - 1]!;
      const current = supported[i]!;
      if (current.tick - previous.tick >= 2 * map.resolution) {
        const center = (previous.tick + current.tick) / 2;
        rests.push({ start: center - restTicks / 2, end: center + restTicks / 2 });
      }
      const previousSection = sectionOf.get(previous.tick)!;
      const currentSection = sectionOf.get(current.tick)!;
      for (let boundaryIndex = previousSection + 1; boundaryIndex <= currentSection; boundaryIndex++) {
        const boundary = boundaries[boundaryIndex]!;
        // Spend the silence already present after the boundary before trimming the previous phrase.
        const start = Math.min(boundary, current.tick - restTicks);
        rests.push({ start, end: boundary });
        for (let j = i - 1; j >= 0 && supported[j]!.tick > start; j--) {
          if (candidates.delete(supported[j]!.tick)) report('phrase_rest', supported[j]!.tick);
        }
      }
    }
  }

  const strengths = supported.map(c => c.strength).sort((a, b) => a - b);
  const chordThreshold = Math.max(2 / 3, strengths[Math.floor(strengths.length * 0.75)] ?? 1);
  const highAccentThreshold = Math.max(0.9, strengths[Math.floor(strengths.length * 0.9)] ?? 1);
  rests.sort((a, b) => a.start - b.start);
  return { chordThreshold, highAccentThreshold, sectionOf, rests };
}

/** Assign a consistent preferred note type before placement and input limits can constrain it. */
export function notePromotions(
  candidates: readonly SnappedCandidate[], map: BpmMap, offset: number, rules: ThumbRules,
  evidence: MusicalEvidence, allowHold: boolean, difficulty: string,
): Map<number, 'chord' | 'hold'> {
  const groups = new Map<string, { heads: number; accents: SnappedCandidate[] }>();
  const promotions = new Map<number, 'chord' | 'hold'>();
  for (const c of candidates) {
    const entry = map.entryAt(c.tick);
    const sustain = candidateSustainMs(c);
    const snapDelay = Math.max(0, map.tickToMs(c.tick) + offset - c.time_ms);
    const canHold = allowHold && sustain - snapDelay >= Math.max(rules.holdMs, 60000 / entry.bpm * rules.beats);
    if (canHold) {
      promotions.set(c.tick, 'hold');
      continue;
    }
    const beatPhase = (c.tick - entry.tick) % map.resolution;
    const threshold = c.band === 'low' ? evidence.chordThreshold : evidence.highAccentThreshold;
    const accentStep = difficulty === 'GLIITCH' ? map.resolution / 2 : map.resolution;
    const accent = beatPhase % accentStep === 0 && c.strength >= threshold;
    const role = c.roles && primaryRole(c.roles);
    if (!role) {
      if (accent) promotions.set(c.tick, 'chord');
      continue;
    }
    const strengthThird = Math.min(2, Math.floor(c.strength * 3));
    // A sustained sound and a brief attack are separate even when their role and strength agree.
    const key = [evidence.sectionOf.get(c.tick), role, c.band, strengthThird, beatPhase].join(':');
    const group = groups.get(key) ?? { heads: 0, accents: [] };
    group.heads++;
    if (accent) group.accents.push(c);
    groups.set(key, group);
  }
  for (const { heads, accents } of groups.values()) {
    if (accents.length === heads) {
      for (const accent of accents) promotions.set(accent.tick, 'chord');
    }
  }
  return promotions;
}
