import type { Candidate, RoleScores } from './types.ts';

export function primaryRole({ perc, harm, vocal }: RoleScores): keyof RoleScores {
  if (perc >= harm && perc >= vocal) return 'perc';
  return harm >= vocal ? 'harm' : 'vocal';
}

export function candidateSustainMs(candidate: Candidate): number {
  return candidate.sustain_ms_role ?? candidate.duration_ms;
}
