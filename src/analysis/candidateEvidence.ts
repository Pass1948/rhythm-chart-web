import type { Candidate, RoleScores } from './types.ts';

export const SLIDE_CONTINUITY_MS = 35;

export function primaryRole({ perc, harm, vocal }: RoleScores): keyof RoleScores {
  if (perc >= harm && perc >= vocal) return 'perc';
  return harm >= vocal ? 'harm' : 'vocal';
}

export function candidateSustainMs(candidate: Candidate): number {
  return candidate.sustain_ms_role ?? candidate.duration_ms;
}

export function roleSustainEndMs(candidate: Candidate, throughAttack = false): number | undefined {
  const duration = throughAttack ? candidate.sustain_ms_continuous ?? candidate.sustain_ms_role : candidate.sustain_ms_role;
  return duration !== undefined && Number.isFinite(duration) ? candidate.time_ms + duration : undefined;
}
