import { HOP } from '../detect.ts';
import { ANALYSIS_SR } from '../prepare.ts';
import type { Candidate, RoleScores } from '../types.ts';
import { primaryRole, SLIDE_CONTINUITY_MS } from '../candidateEvidence.ts';
import { percussionMask } from './hpss.ts';
import { buildPitchClassTable } from './melody.ts';
import { DRUMS, VOCAL, hasStereoEnergy } from './modeConfig.ts';
import { replaceSorted } from './slidingMedian.ts';
import { BINS, CenterSpectrumStream, binHz, binRange } from './stft.ts';
import type { CenterFrame } from './stft.ts';
import type { StereoInput } from './vocal.ts';

const STRIDE = 2;
const FRAME_MS = (STRIDE * HOP * 1000) / ANALYSIS_SR;
const RADIUS = 10; // 현재 프레임에서 앞뒤 약 100ms
const FREQ_OFFSET = 4; // 현재 빈에서 좌우 약 86Hz
const FLUX_LAG = 2;
const EPSILON = 1e-10;
const MIN_REATTACK_MS = 70;
type Role = keyof RoleScores;

function median3(a: number, b: number, c: number): number {
  return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
}

/** 공통 STFT 프레임의 일부로 HPSS를 근사해 후보에 성분 점수와 지속시간을 붙인다. */
export function collectRoles(sampleCount: number, stereo?: StereoInput, reuseVocalStream = false): {
  visit: (frame: number, mag: Float32Array) => void;
  visitCenter: (frame: number, spectrum: CenterFrame) => void;
  annotate: (candidates: Candidate[], tempoCandidates: Candidate[]) => void;
  chroma: { values: Float32Array; frameMs: number };
} {
  const frames = 1 + Math.floor(sampleCount / (STRIDE * HOP));
  const width = 2 * RADIUS + 1;
  const spectra = Array.from({ length: width }, () => new Float32Array(BINS));
  const pitchClass = buildPitchClassTable();
  const chroma = new Float32Array(frames * 12);
  const percEnergy = new Float32Array(frames);
  const harmEnergy = new Float32Array(frames);
  const vocalEnergy = new Float32Array(frames);
  const centerEnergy = stereo ? new Float32Array(frames) : undefined;
  // 앱은 보컬 모드에만 스테레오를 전달한다. 다른 모드에 직접 전달하면 중앙 성분 FFT가 추가된다.
  const centerStream = stereo && !reuseVocalStream
    ? new CenterSpectrumStream(stereo.left, stereo.right, VOCAL.sideSuppress)
    : undefined;
  const centerFrame: CenterFrame = { center: new Float32Array(BINS), midEnergy: 0, sideEnergy: 0 };
  let midSum = 0;
  let sideSum = 0;
  const percFlux = new Float32Array(frames);
  const harmFlux = new Float32Array(frames);
  const percHistory = Array.from({ length: FLUX_LAG + 1 }, () => new Float32Array(BINS));
  const harmHistory = Array.from({ length: FLUX_LAG + 1 }, () => new Float32Array(BINS));
  const [voiceLo, voiceHi] = binRange(VOCAL.bandHz, ANALYSIS_SR);
  const [lo, hi] = binRange([DRUMS.lowHz[0], DRUMS.highHz[1]], ANALYSIS_SR);
  const timeWindow = new Float32Array((hi - lo) * width);
  const weights = Float32Array.from({ length: BINS }, (_, k) => {
    const hz = binHz(k, ANALYSIS_SR);
    return hz < DRUMS.midHz[0] ? DRUMS.weight.low : hz < DRUMS.highHz[0] ? DRUMS.weight.mid : DRUMS.weight.high;
  });

  function initTimeWindow(): void {
    // 첫 중심 프레임에서 창 바깥은 양 끝 프레임 값으로 채운다.
    for (let k = lo; k < hi; k++) {
      const base = (k - lo) * width;
      for (let j = 0; j < width; j++) {
        const frame = Math.max(0, Math.min(frames - 1, j - RADIUS));
        timeWindow[base + j] = spectra[frame]![k]!;
      }
      timeWindow.subarray(base, base + width).sort();
    }
  }

  function advanceTimeWindow(leaving: Float32Array, entering: Float32Array): void {
    if (leaving === entering) return;
    for (let k = lo; k < hi; k++) {
      const oldValue = leaving[k]!;
      const newValue = entering[k]!;
      if (oldValue !== newValue) replaceSorted(timeWindow, (k - lo) * width, width, oldValue, newValue);
    }
  }

  function measure(t: number): void {
    const current = spectra[t % width]!;
    const prevPerc = percHistory[Math.max(0, t - FLUX_LAG) % percHistory.length]!;
    const prevHarm = harmHistory[Math.max(0, t - FLUX_LAG) % harmHistory.length]!;
    const nextPerc = percHistory[t % percHistory.length]!;
    const nextHarm = harmHistory[t % harmHistory.length]!;
    const row = t * 12;
    let chromaTotal = 0;
    let ep = 0;
    let eh = 0;
    let ev = 0;
    let fp = 0;
    let fh = 0;
    for (let k = lo; k < hi; k++) {
      const mag = current[k]!;
      const timeMedian = timeWindow[(k - lo) * width + RADIUS]!;
      const freqMedian = median3(current[Math.max(0, k - FREQ_OFFSET)]!, mag, current[Math.min(BINS - 1, k + FREQ_OFFSET)]!);
      const p = mag * percussionMask(timeMedian, freqMedian);
      const h = mag - p;
      const dp = Math.max(0, p - prevPerc[k]!);
      const dh = Math.max(0, h - prevHarm[k]!);
      nextPerc[k] = p;
      nextHarm[k] = h;
      ep += p * p;
      eh += h * h;
      fp += weights[k]! * dp * dp;
      fh += dh * dh;
      if (k >= voiceLo && k < voiceHi) ev += h * h;
      const pc = pitchClass[k]!;
      if (pc >= 0) {
        chroma[row + pc]! += h;
        chromaTotal += h;
      }
    }
    if (chromaTotal > 0) {
      for (let pc = 0; pc < 12; pc++) chroma[row + pc]! /= chromaTotal;
    }
    percEnergy[t] = ep;
    harmEnergy[t] = eh;
    vocalEnergy[t] = ev;
    percFlux[t] = fp;
    harmFlux[t] = fh;
  }

  function visit(frame: number, mag: Float32Array): void {
    if (frame % STRIDE !== 0) return;
    const t = frame / STRIDE;
    if (centerStream) {
      centerStream.readAt(frame, centerFrame);
      visitCenter(frame, centerFrame);
    }
    // 새 프레임이 링의 가장 오래된 슬롯을 덮기 전에 정렬 창을 한 칸 민다.
    if (t > RADIUS) advanceTimeWindow(spectra[Math.max(0, t - width) % width]!, mag);
    const slot = spectra[t % width]!;
    slot.set(mag);
    if (t === Math.min(RADIUS, frames - 1)) initTimeWindow();
    if (t >= RADIUS) measure(t - RADIUS);
    if (t === frames - 1) {
      for (let tail = Math.max(0, t - RADIUS + 1); tail <= t; tail++) {
        if (tail > 0) advanceTimeWindow(spectra[Math.max(0, tail - RADIUS - 1) % width]!, slot);
        measure(tail);
      }
    }
  }

  function visitCenter(frame: number, spectrum: CenterFrame): void {
    if (!centerEnergy || frame % STRIDE !== 0) return;
    let power = 0;
    for (let k = voiceLo; k < voiceHi; k++) power += spectrum.center[k]! ** 2;
    centerEnergy[frame / STRIDE] = power;
    midSum += spectrum.midEnergy;
    sideSum += spectrum.sideEnergy;
  }

  function hasStereo(): boolean {
    return !!centerEnergy && hasStereoEnergy(midSum, sideSum);
  }

  function voicePower(t: number): number {
    const bandPower = vocalEnergy[t]!;
    return hasStereo() ? Math.min(bandPower, centerEnergy![t]!) : bandPower;
  }

  function frameAt(timeMs: number): number {
    return Math.min(frames - 1, Math.max(0, Math.round(timeMs / FRAME_MS)));
  }

  function chromaChange(before: number, after: number): number {
    let change = 0;
    for (let pc = 0; pc < 12; pc++) change += Math.abs(chroma[after * 12 + pc]! - chroma[before * 12 + pc]!);
    return 0.5 * change;
  }

  function scoresAt(timeMs: number): RoleScores {
    const t = frameAt(timeMs);
    let ep = 0;
    let eh = 0;
    let ev = 0;
    let fp = 0;
    let fh = 0;
    for (let i = Math.max(0, t - 1); i <= Math.min(frames - 1, t + 3); i++) {
      ep += percEnergy[i]!;
      eh += harmEnergy[i]!;
      ev += voicePower(i);
      fp += percFlux[i]!;
      fh += harmFlux[i]!;
    }
    // 새 음의 에너지가 시간 중앙값에 자리 잡기 전에는 크로마 변화로 화음 공격을 보강한다.
    fh += chromaChange(Math.max(0, t - 3), Math.min(frames - 1, t + 3)) * eh / 3;
    const energy = ep + eh + EPSILON;
    const attack = fp + fh;
    const percShare = ep / energy;
    const harmShare = eh / energy;
    const perc = Math.sqrt(0.35 * percShare + 0.65 * (attack > EPSILON ? fp / attack : percShare));
    const harm = Math.sqrt(0.35 * harmShare + 0.65 * (attack > EPSILON ? fh / attack : harmShare));
    const vocalWeight = hasStereo() ? 1.15 : 0.75;
    const vocal = Math.min(1, vocalWeight * harm * Math.sqrt(ev / (eh + EPSILON)));
    return { perc, harm, vocal };
  }

  function power(role: Role, frame: number): number {
    if (role === 'perc') return percEnergy[frame]!;
    return role === 'harm' ? harmEnergy[frame]! : voicePower(frame);
  }

  function peakPower(role: Role, start: number, end: number): number {
    let peak = 0;
    for (let i = Math.max(0, start); i <= Math.min(frames - 1, end); i++) peak = Math.max(peak, power(role, i));
    return peak;
  }

  function isReattack(role: Role, timeMs: number): boolean {
    if (role === 'perc') return true;
    const t = frameAt(timeMs);
    const after = peakPower(role, t, t + 4);
    const before = peakPower(role, t - 9, t - 3);
    // 짧은 저하가 회복될 때는 저하 이전의 에너지와도 비교한다.
    if (after <= EPSILON) return false;
    if (after > 1.6 * before) return true;
    return after >= 0.5 * before && chromaChange(Math.max(0, t - 6), Math.min(frames - 1, t + 4)) >= 0.25;
  }

  function remainsAudibleThrough(role: Role, attackMs: number): boolean {
    if (role === 'perc') return false;
    const frame = frameAt(attackMs);
    if (frame < 8 || frame + 6 >= frames) return false;
    const before = peakPower(role, frame - 8, frame - 4);
    if (before <= EPSILON || chromaChange(frame - 6, frame + 6) >= 0.18) return false;
    for (let i = frame - 4; i <= frame + 5; i++) {
      if (power(role, i) < 0.30 * before || chromaChange(frame - 6, i) >= 0.25) return false;
    }
    return true;
  }

  function sustain(role: Role, timeMs: number, reattack: number | undefined): number {
    const isPerc = role === 'perc';
    const start = frameAt(timeMs);
    const peak = peakPower(role, start, start + (isPerc ? 2 : 4));
    if (peak <= EPSILON) return 0;
    const threshold = peak * (isPerc ? 0.16 : 0.1);
    const grace = isPerc ? 2 : 6; // 문턱 미만이 이어지는 약 20/60ms
    const audioEnd = (sampleCount * 1000) / ANALYSIS_SR;
    let endMs = Math.min(audioEnd, timeMs + (isPerc ? 120 : 6000), reattack ?? Infinity);
    let below = 0;
    for (let i = start; i < frames && i * FRAME_MS < endMs; i++) {
      below = power(role, i) < threshold ? below + 1 : 0;
      if (below === grace) {
        endMs = (i - below + 1) * FRAME_MS;
        break;
      }
    }
    return Math.round(Math.max(0, endMs - timeMs) * 10) / 10;
  }

  return {
    visit,
    visitCenter,
    chroma: { values: chroma, frameMs: FRAME_MS },
    annotate(candidates, tempoCandidates) {
      const times = [...new Set([...candidates, ...tempoCandidates].map((c) => c.time_ms))].sort((a, b) => a - b);
      const scores = new Map<number, RoleScores>();
      const attacks: Record<Role, number[]> = { perc: [], harm: [], vocal: [] };
      for (const timeMs of times) {
        const roles = scoresAt(timeMs);
        scores.set(timeMs, roles);
        const role = primaryRole(roles);
        if (isReattack(role, timeMs)) attacks[role].push(timeMs);
      }
      const next: Record<Role, number> = { perc: 0, harm: 0, vocal: 0 };
      // 가까운 피크는 온셋 보정으로 순서가 바뀔 수 있다. 기존 반환 순서는 유지한다.
      const byTime = [...candidates].sort((a, b) => a.time_ms - b.time_ms);
      for (const candidate of byTime) {
        const roles = scores.get(candidate.time_ms)!;
        const role = primaryRole(roles);
        const roleAttacks = attacks[role];
        while (next[role] < roleAttacks.length && roleAttacks[next[role]]! <= candidate.time_ms + MIN_REATTACK_MS) next[role]++;
        candidate.roles = roles;
        const attack = roleAttacks[next[role]];
        const duration = sustain(role, candidate.time_ms, attack);
        candidate.sustain_ms_role = duration;
        if (attack !== undefined && Math.abs(candidate.time_ms + duration - attack) < 0.1 &&
            remainsAudibleThrough(role, attack)) {
          const through = sustain(role, candidate.time_ms, roleAttacks[next[role] + 1]);
          if (candidate.time_ms + through >= attack + SLIDE_CONTINUITY_MS) candidate.sustain_ms_continuous = through;
        }
      }
    },
  };
}
