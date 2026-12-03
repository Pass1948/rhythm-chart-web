import { expect, it } from 'vitest';
import { analyzeAudio } from '../src/analysis/analyze.ts';
import { MONO_VOCAL_NOTICE } from '../src/analysis/modes/modeConfig.ts';
import { withStereo } from '../src/analysis/modes/vocal.ts';
import type { Candidate } from '../src/analysis/types.ts';
import { newChart } from '../src/core/schema.ts';
import { generateChart } from '../src/generate/index.ts';
import { SongStore, createMemoryAdapter } from '../src/storage/songStore.ts';
import { makePeriodicHats, makeReverberantHit, makeSyntheticDrums, matchOnsets } from './synth.ts';
import { addTone, makeDrumMelody } from './synthModes.ts';

function candidateNear(candidates: Candidate[], timeMs: number): Candidate {
  const candidate = candidates.find((c) => Math.abs(c.time_ms - timeMs) < 40);
  expect(candidate, `${timeMs}ms 온셋`).toBeDefined();
  return candidate!;
}

function sustainedChord(samples: Float32Array, startMs: number): Float32Array {
  for (const freq of [261.63, 329.63, 392]) addTone(samples, startMs, freq, 1.6, 0.12);
  return samples;
}

it('드럼만 있는 온셋은 타악 점수가 가장 높다', async () => {
  const { samples } = makeSyntheticDrums({ bpm: 120, seconds: 3, startMs: 300 });
  const { candidates } = await analyzeAudio(samples, {});
  for (const timeMs of [300, 550, 800]) {
    const { roles } = candidateNear(candidates, timeMs);
    expect(roles).toBeDefined();
    expect(roles!.perc).toBeGreaterThan(Math.max(roles!.harm, roles!.vocal));
  }
});

it('지속 화음의 온셋은 화음 점수가 가장 높다', async () => {
  const samples = sustainedChord(new Float32Array(3 * 22050), 425);
  const { candidates } = await analyzeAudio(samples, {});
  const { roles, sustain_ms_role: sustain } = candidateNear(candidates, 425);
  expect(roles).toBeDefined();
  expect(roles!.harm).toBeGreaterThan(Math.max(roles!.perc, roles!.vocal));
  expect(sustain).toBeGreaterThan(1450);
});

it.each([100, 50, 125, 200])('%ims 주기로 반복되는 하이햇을 타악으로 분류한다', async (periodMs) => {
  const { samples, hits } = makePeriodicHats(periodMs);
  const { candidates } = await analyzeAudio(samples, { minGapMs: 30 });
  const reference = hits.filter((time) => time >= 1000 && time < 3000);
  const percussiveOnsets = candidates
    .filter(({ roles }) => roles && roles.perc > Math.max(roles.harm, roles.vocal))
    .map(({ time_ms }) => time_ms);
  const { matched } = matchOnsets(reference, percussiveOnsets, 20);
  expect(matched).toBe(reference.length);
});

it.each(['모노', '좌우 동일 채널'])('%s 입력의 보컬 점수는 화음 점수의 75%%를 넘지 않는다', async (input) => {
  const samples = sustainedChord(new Float32Array(3 * 22050), 425);
  const options = { detector: 'vocal' } as const;
  const { candidates, warnings } = await analyzeAudio(
    samples,
    input === '모노' ? options : withStereo(options, samples, samples.slice()),
  );
  const { roles } = candidateNear(candidates, 425);
  expect(roles!.vocal).toBeGreaterThan(0);
  expect(roles!.vocal).toBeLessThanOrEqual(0.75 * roles!.harm);
  expect(warnings).toContain(MONO_VOCAL_NOTICE);
});

it('드럼과 화음이 동시에 시작하면 검출 모드와 관계없이 두 점수가 남는다', async () => {
  const { samples } = makeSyntheticDrums({ bpm: 120, seconds: 3, startMs: 300 });
  sustainedChord(samples, 800);
  for (const detector of ['hybrid', 'drums', 'melody', 'vocal'] as const) {
    const { candidates } = await analyzeAudio(samples, { detector });
    const { roles } = candidateNear(candidates, 800);
    expect(roles, detector).toBeDefined();
    expect(roles!.perc, detector).toBeGreaterThan(0.2);
    expect(roles!.harm, detector).toBeGreaterThan(0.2);
    expect(roles!.vocal, detector).toBeGreaterThan(0);
    for (const score of Object.values(roles!)) expect(score).toBeLessThanOrEqual(1);
  }
});

it('스테레오 중앙의 지속음에는 한쪽에 치우친 음보다 높은 보컬 근사 점수가 붙는다', async () => {
  const left = new Float32Array(3 * 22050);
  const right = new Float32Array(left.length);
  addTone(left, 400, 440, 0.45, 0.18);
  addTone(right, 400, 440, 0.45, 0.18);
  addTone(left, 1200, 440, 0.45, 0.36);
  const mono = left.map((x, i) => (x + right[i]!) / 2);
  const { candidates } = await analyzeAudio(mono, withStereo({}, left, right));
  const center = candidateNear(candidates, 400).roles!;
  const side = candidateNear(candidates, 1200).roles!;
  expect(center.vocal).toBeGreaterThan(center.harm);
  expect(center.vocal).toBeGreaterThan(side.vocal + 0.5);
  expect(candidateNear(candidates, 400).sustain_ms_role).toBeGreaterThan(350);
});

it('화음의 지속시간은 도중의 드럼 온셋에서 끊기지 않는다', async () => {
  const { samples } = makeSyntheticDrums({ bpm: 120, seconds: 3, startMs: 300 });
  sustainedChord(samples, 425);
  const { candidates } = await analyzeAudio(samples, {});
  const chord = candidateNear(candidates, 425);
  expect(chord.sustain_ms_role).toBeGreaterThan(chord.duration_ms + 900);
  expect(chord.sustain_ms_role).toBeGreaterThan(1400);
  expect(chord.sustain_ms_role).toBeLessThan(1700);
});

it('지속 화음을 짧은 음량 저하에서 끝내지 않는다', async () => {
  const samples = sustainedChord(new Float32Array(3 * 22050), 425);
  samples.fill(0, Math.round(0.9 * 22050), Math.round(0.935 * 22050));
  const { candidates } = await analyzeAudio(samples, {});
  expect(candidateNear(candidates, 425).sustain_ms_role).toBeGreaterThan(1400);
});

it('화음 에너지가 이어져도 같은 성분의 새 공격에서 지속시간을 제한한다', async () => {
  const samples = sustainedChord(new Float32Array(3 * 22050), 425);
  for (const freq of [293.66, 369.99, 440]) addTone(samples, 1100, freq, 1.1, 0.14);
  const { candidates } = await analyzeAudio(samples, {});
  candidateNear(candidates, 1100);
  const chord = candidateNear(candidates, 425);
  expect(chord.sustain_ms_role).toBeGreaterThan(580);
  expect(chord.sustain_ms_role).toBeLessThan(730);
});

it('타격음에 긴 잔향이 있어도 타악 지속시간은 짧다', async () => {
  const { candidates } = await analyzeAudio(makeReverberantHit(), { minGapMs: 500 });
  const hit = candidateNear(candidates, 400);
  expect(hit.duration_ms).toBeGreaterThan(200);
  expect(hit.sustain_ms_role).toBeGreaterThan(0);
  expect(hit.sustain_ms_role).toBeLessThanOrEqual(120);
});

it('새 필드가 있는 분석과 없는 분석 모두 저장 후 각 생성 결과를 유지한다', async () => {
  const { samples } = makeDrumMelody({ seconds: 5 });
  const analysis = await analyzeAudio(samples, {});
  const legacy = {
    ...analysis,
    candidates: analysis.candidates.map(({ time_ms, strength, band, duration_ms }) => ({ time_ms, strength, band, duration_ms })),
  };
  const store = new SongStore(createMemoryAdapter());
  const song = await store.addSong({
    name: '성분 분석 호환',
    blob: new Blob(),
    meta: { fileName: 'test.wav', mime: 'audio/wav', size: 0, sha256: 'test', durationMs: 5000 },
    chart: newChart('성분 분석 호환', '', 'test.wav', 5000),
  });
  const legacyNotes = generateChart(legacy, { difficulty: 'HARD' }).notes;
  expect(legacyNotes.length).toBeGreaterThan(0);
  for (const result of [legacy, analysis]) {
    const parsed = JSON.parse(JSON.stringify(result));
    await store.saveAnalysis(song.id, parsed);
    const saved = (await store.get(song.id, false))?.analysis;
    expect(saved?.candidates).toEqual(result.candidates);
    expect(saved?.version).toBe(legacy.version);
    expect(generateChart(saved!, { difficulty: 'HARD' }).notes).toEqual(generateChart(result, { difficulty: 'HARD' }).notes);
  }
});
