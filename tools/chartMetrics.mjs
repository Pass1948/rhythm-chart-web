import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { rolldown } from 'rolldown';

const USAGE = `Usage:
  node tools/chartMetrics.mjs <chart.json> [analysis.json] [--json <output.json|->] [--onset-threshold <0–1>]
  node tools/chartMetrics.mjs --synthetic [--json <output.json|->] [--onset-threshold <0–1>]

All difficulties are measured. --json saves full results. Use --json - for JSON on stdout.
--synthetic measures EASY, NORMAL, HARD and GLIITCH on the repository's synthetic drum track.`;

async function loadEntry(path) {
  const bundle = await rolldown({ input: fileURLToPath(new URL(path, import.meta.url)) });
  try {
    const { output } = await bundle.generate({ format: 'esm', codeSplitting: false });
    const entry = output.find(item => item.type === 'chunk' && item.isEntry);
    return await import(`data:text/javascript;base64,${Buffer.from(entry.code).toString('base64')}`);
  } finally {
    await bundle.close();
  }
}

async function readJson(path) {
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}

async function runSynthetic(chartMetrics, options) {
  const [{ makeSyntheticDrums }, { analyzeAudio }, { finalizeMono }, { generateChart }] = await Promise.all([
    loadEntry('../test/synth.ts'),
    loadEntry('../src/analysis/analyze.ts'),
    loadEntry('../src/analysis/prepare.ts'),
    loadEntry('../src/generate/generate.ts'),
  ]);
  const fixture = { bpm: 120, seconds: 30, startMs: 370 };
  const analysisOptions = { detector: 'hybrid', sensitivity: 60, minGapMs: 75 };
  const { samples } = makeSyntheticDrums(fixture);
  const analysis = await analyzeAudio(finalizeMono(samples).samples, analysisOptions);
  const results = ['EASY', 'NORMAL', 'HARD', 'GLIITCH'].map(difficulty => {
    const { chart } = generateChart(analysis, { difficulty, key_mode: 4 });
    return chartMetrics(chart, analysis, options);
  });
  const source = { fixture: 'test/synth.ts', ...fixture, analysisOptions,
    analysisTiming: { bpm: analysis.timing.bpm, offsetMs: analysis.timing.audio_offset_ms },
    candidateCount: analysis.candidates.length };
  return { source, results };
}

async function runChart(chartMetrics, chartPath, analysisPath, options) {
  const [chart, analysis] = await Promise.all([
    readJson(chartPath),
    analysisPath ? readJson(analysisPath) : undefined,
  ]);
  if (!Array.isArray(chart?.difficulties) || !chart.difficulties.length) {
    throw new Error('The chart JSON must include at least one difficulty.');
  }
  if (analysisPath && !Array.isArray(analysis?.candidates)) {
    throw new Error('The analysis JSON must include a candidates array.');
  }
  return {
    source: { chart: chartPath, analysis: analysisPath ?? null, candidateCount: analysis?.candidates.length ?? null },
    results: chart.difficulties.map(difficulty => chartMetrics({ ...chart, difficulties: [difficulty] }, analysis, options)),
  };
}

function printTable(results) {
  const pct = value => value === null ? '—' : `${(100 * value).toFixed(1)}%`;
  const grid = [4, 8, 12, 16, 32];
  const rows = results.map(result => ({
    difficulty: result.difficulty,
    notes: result.noteCount,
    'M1 onset': pct(result.m1.value),
    'M2 bits': result.m2.value?.toFixed(3) ?? '—',
    'M3 rhythm / lane': result.m3.value ?
      `${pct(result.m3.value.rhythmAgreement)} / ${pct(result.m3.value.laneAgreement)}` : '—',
    'M5 r': result.m5.value?.toFixed(3) ?? '—',
    'M6 holds': pct(result.m6.value),
    'M7 chords': pct(result.m7.value),
    'M8 max / run': `${pct(result.m8.value.maxImbalance)} / ${result.m8.value.longestRunAboveThreshold}`,
    'M9 violations': result.m9.value,
    'M10 4/8/12/16/32 | off': `${grid.map(d => pct(result.m10.value.ratios[d])).join('/')} | ${result.m10.value.offGridCount}`,
    'M11 peak / rank': result.m11.value ?
      `${result.m11.value.densityRatio.toFixed(2)}× / ${result.m11.value.energyRank ?? '—'}` : '—',
  }));
  console.table(rows);
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      synthetic: { type: 'boolean' },
      json: { type: 'string' },
      'onset-threshold': { type: 'string' },
    },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (values.synthetic ? positionals.length > 0 : positionals.length < 1 || positionals.length > 2) {
    throw new Error(USAGE);
  }
  const options = values['onset-threshold'] === undefined ? {} : { onsetStrengthThreshold: Number(values['onset-threshold']) };
  const { chartMetrics } = await loadEntry('../src/generate/metrics.ts');
  const report = values.synthetic ?
    await runSynthetic(chartMetrics, options) : await runChart(chartMetrics, positionals[0], positionals[1], options);
  if (values.json === '-') {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  printTable(report.results);
  if (values.json) await writeFile(values.json, JSON.stringify(report, null, 2) + '\n');
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
