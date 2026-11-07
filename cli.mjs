#!/usr/bin/env node
// @ts-check
// SignalProof Bench Inspector — zero-dependency CLI
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze, demo, parseCSV, isFiniteNumber } from './engine.mjs';
import { explain } from './api/analyze.mjs';
import { compareReports } from './comparison.mjs';

/**
 * @typedef {import('./engine.mjs').DemoKind} DemoKind
 * @typedef {import('./engine.mjs').SignalRow} SignalRow
 * @typedef {import('./engine.mjs').SignalReport} SignalReport
 * @typedef {import('./engine.mjs').EvidenceItem} EvidenceItem
 * @typedef {import('./api/analyze.mjs').ExplanationResult} ExplanationResult
 *
 * @typedef {object} CliOptions
 * @property {DemoKind | null} demo
 * @property {string | null} file
 * @property {number} fs
 * @property {number} railMin
 * @property {number} railMax
 * @property {boolean} explain
 * @property {'en' | 'id'} lang
 * @property {boolean} json
 * @property {boolean} help
 * @property {string | null} compare
 * @property {DemoKind | null} compareDemo
 *
 * @typedef {object} CliComparisonItem
 * @property {string} id
 * @property {string} label
 * @property {string} unit
 * @property {number | null} before
 * @property {number | null} after
 * @property {number | null} primary
 * @property {number | null} reference
 * @property {number | null} delta
 * @property {string} [deltaDisplay]
 *
 * @typedef {object} CliComparisonResult
 * @property {CliComparisonItem[]} evidence
 * @property {string[]} cleared
 * @property {string[]} added
 * @property {string} [comparabilityWarning]
 * @property {string} notice
 *
 * @typedef {object} CliRuntimeDeps
 * @property {(line: string) => void} [stdout]
 * @property {(line: string) => void} [stderr]
 * @property {(filePath: string) => Promise<string>} [readText]
 * @property {(report: SignalReport, lang: 'en' | 'id') => Promise<ExplanationResult>} [explainFn]
 */

/** @type {readonly DemoKind[]} */
const VALID_KINDS = ['healthy', 'hum', 'clipping', 'gaps', 'flat'];

/** @type {readonly ('en' | 'id')[]} */
const VALID_LANGS = ['en', 'id'];

const SPARK_CHARS = ['\u2581', '\u2582', '\u2583', '\u2584', '\u2585', '\u2586', '\u2587', '\u2588'];

export class CliUsageError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

/** @returns {string} */
export function getHelpText() {
  return `SignalProof Bench Inspector — zero-dependency CLI

Usage:
  node cli.mjs --demo <healthy|hum|clipping|gaps|flat> [--fs 250] [--rail-min 0] [--rail-max 3.3] [--explain] [--lang en|id] [--json]
  node cli.mjs --file <path.csv> [--rail-min 0] [--rail-max 3.3] [--explain] [--lang en|id] [--json]

Options:
  --demo <kind>     Synthetic preset: healthy | hum | clipping | gaps | flat
  --file <path>     Path to CSV capture (header time_s,value)
  --fs <number>     Sample rate for demo (default 250, only with --demo)
  --rail-min <num>  ADC rail minimum (default 0)
  --rail-max <num>  ADC rail maximum (default 3.3)
  --explain         Request live Meta Muse Spark Open explanation (needs BASETEN_API_KEY or FIREWORKS_API_KEY)
  --lang <en|id>    Explanation language (default en)
  --json            Output raw JSON instead of ASCII table
  --compare <path>  Reference CSV for side-by-side E1-E6 comparison
  --compare-demo <kind> Reference synthetic preset for side-by-side comparison
  --help, -h        Show this help

Examples:
  node cli.mjs --demo hum --fs 250
  node cli.mjs --demo gaps --rail-min 0 --rail-max 3.3
  node cli.mjs --file samples/hum.csv --explain --lang id
  node cli.mjs --demo flat --json
  node cli.mjs --demo healthy --compare-demo hum
  node cli.mjs --demo healthy --compare-demo gaps --json`;
}

/**
 * @param {string | undefined} raw
 * @param {string} flagName
 * @param {boolean} [positiveOnly=false]
 * @returns {number}
 */
function parseNumericFlag(raw, flagName, positiveOnly = false) {
  if (raw === undefined || raw.trim() === '') {
    throw new CliUsageError(`${flagName} requires a number`);
  }
  const num = Number(raw);
  if (!isFiniteNumber(num) || (positiveOnly && num <= 0)) {
    throw new CliUsageError(`Invalid ${flagName} '${raw}'`);
  }
  return num;
}

/**
 * @param {string | undefined} raw
 * @param {string} flagLabel
 * @returns {DemoKind}
 */
function parseDemoKindFlag(raw, flagLabel) {
  if (!raw) {
    throw new CliUsageError(`${flagLabel} requires a value (healthy|hum|clipping|gaps|flat)`);
  }
  if (!VALID_KINDS.includes(/** @type {DemoKind} */ (raw))) {
    const prefix = flagLabel === '--compare-demo' ? 'Unknown compare demo kind' : 'Unknown demo kind';
    throw new CliUsageError(`${prefix} '${raw}'. Use: ${VALID_KINDS.join('|')}`);
  }
  return /** @type {DemoKind} */ (raw);
}

/**
 * Parse CLI argv tokens into a validated `CliOptions` structure.
 *
 * @param {readonly string[]} argv
 * @returns {CliOptions}
 */
export function parseArgs(argv) {
  /** @type {CliOptions} */
  const out = {
    demo: null,
    file: null,
    fs: 250,
    railMin: 0,
    railMax: 3.3,
    explain: false,
    lang: 'en',
    json: false,
    help: false,
    compare: null,
    compareDemo: null,
  };

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
    } else if (arg === '--demo') {
      out.demo = parseDemoKindFlag(argv[++i], '--demo');
    } else if (arg === '--file') {
      const val = argv[++i];
      if (!val) throw new CliUsageError('--file requires a path');
      out.file = val;
    } else if (arg === '--fs') {
      out.fs = parseNumericFlag(argv[++i], '--fs', true);
    } else if (arg === '--rail-min') {
      out.railMin = parseNumericFlag(argv[++i], '--rail-min', false);
    } else if (arg === '--rail-max') {
      out.railMax = parseNumericFlag(argv[++i], '--rail-max', false);
    } else if (arg === '--explain') {
      out.explain = true;
    } else if (arg === '--lang') {
      const val = argv[++i];
      if (!val) throw new CliUsageError('--lang requires en or id');
      if (!VALID_LANGS.includes(/** @type {'en' | 'id'} */ (val))) {
        throw new CliUsageError(`Invalid --lang '${val}'. Use en|id`);
      }
      out.lang = /** @type {'en' | 'id'} */ (val);
    } else if (arg === '--json') {
      out.json = true;
    } else if (arg === '--compare') {
      const val = argv[++i];
      if (!val) throw new CliUsageError('--compare requires a path');
      out.compare = val;
    } else if (arg === '--compare-demo') {
      out.compareDemo = parseDemoKindFlag(argv[++i], '--compare-demo');
    } else {
      throw new CliUsageError(`Unknown option '${arg}'`);
    }
  }

  if (out.help) return out;
  if (!out.demo && !out.file) throw new CliUsageError('Provide --demo <kind> or --file <path.csv>');
  if (out.demo && out.file) throw new CliUsageError('Use either --demo or --file, not both');
  if (out.compare && out.compareDemo) throw new CliUsageError('Use either --compare or --compare-demo, not both');
  return out;
}

/**
 * @param {{ id: string, unit: string, value: number | null }} item
 * @returns {string}
 */
export function fmtValueForEvidence(item) {
  if (item.value === null) return 'Unavailable';
  if (item.unit === 'gaps' || item.id === 'E5') return String(item.value);
  return Number(item.value).toFixed(3);
}

/**
 * @param {string} id
 * @param {number | null | undefined} delta
 * @returns {string}
 */
export function fmtDelta(id, delta) {
  if (delta === null || delta === undefined) return 'WITHHELD';
  if (id === 'E5') return Number.isInteger(delta) ? String(delta) : Number(delta).toFixed(3);
  return Number(delta).toFixed(3);
}

/**
 * Build comparison metrics with gap-window fallback when sample counts differ only due to dropped intervals.
 *
 * @param {SignalReport} reference
 * @param {SignalReport} current
 * @returns {CliComparisonResult}
 */
export function buildComparison(reference, current) {
  try {
    const strict = compareReports(reference, current);
    return {
      ...strict,
      evidence: strict.evidence.map((e) => ({
        ...e,
        primary: e.after,
        reference: e.before,
      })),
    };
  } catch (err) {
    const sameRails = reference.railMin === current.railMin && reference.railMax === current.railMax;
    const sameSamples = reference.samples === current.samples;
    const refGaps = reference.evidence.find((e) => e.id === 'E5')?.value || 0;
    const curGaps = current.evidence.find((e) => e.id === 'E5')?.value || 0;
    const hasGaps = refGaps > 0 || curGaps > 0;
    const sameWindow = Math.abs(reference.duration - current.duration) <= 0.1 * Math.max(reference.duration, current.duration, 1e-9);
    const fsDrift = Math.abs(reference.fs - current.fs) <= 0.05 * Math.max(reference.fs, current.fs);

    if (!sameRails || !fsDrift || (!sameSamples && !(hasGaps && sameWindow))) {
      throw err;
    }

    const refById = new Map(reference.evidence.map((r) => [r.id, r]));
    const evidence = current.evidence.map((e) => {
      const before = refById.get(e.id);
      const afterVal = e.value;
      const beforeVal = before ? before.value : null;
      const delta = beforeVal === null || afterVal === null ? null : afterVal - beforeVal;
      return {
        id: e.id,
        label: e.label,
        unit: e.unit,
        before: beforeVal,
        after: afterVal,
        primary: afterVal,
        reference: beforeVal,
        delta,
        deltaDisplay: delta === null ? 'WITHHELD' : Number(delta).toFixed(3),
      };
    });

    const curFindingSet = new Set(current.findings.map((c) => c.id));
    const refFindingSet = new Set(reference.findings.map((r) => r.id));
    const cleared = reference.findings.filter((f) => f.id !== 'no-flags' && !curFindingSet.has(f.id)).map((f) => f.id);
    const added = current.findings.filter((f) => f.id !== 'no-flags' && !refFindingSet.has(f.id)).map((f) => f.id);
    const warningMsg = err instanceof Error ? err.message : String(err);

    return {
      evidence,
      cleared,
      added,
      comparabilityWarning: warningMsg,
      notice: 'Changes describe these captures only. They do not prove a repair, a cause, or sensor accuracy.',
    };
  }
}

/**
 * @param {readonly string[]} headers
 * @param {ReadonlyArray<readonly (string | number)[]>} rows
 * @param {readonly number[]} colWidths
 * @returns {string}
 */
export function renderTable(headers, rows, colWidths) {
  const border = '+' + colWidths.map((w) => '-'.repeat(w + 2)).join('+') + '+';
  /**
   * @param {string | number} cell
   * @param {number} width
   */
  const padCell = (cell, width) => {
    const str = String(cell);
    return ` ${str}${' '.repeat(Math.max(0, width - str.length))} `;
  };

  const lines = [
    border,
    '|' + headers.map((h, i) => padCell(h, colWidths[i])).join('|') + '|',
    border,
  ];
  for (const row of rows) {
    lines.push('|' + row.map((c, i) => padCell(c, colWidths[i])).join('|') + '|');
  }
  lines.push(border);
  return lines.join('\n');
}

/**
 * Render a Unicode 8-level sparkline in O(N) time and O(1) call-stack space (safe for >100k samples).
 *
 * @param {ArrayLike<number>} values
 * @returns {string}
 */
export function sparkline(values) {
  if (!values || values.length === 0) return '';
  let min = values[0];
  let max = values[0];
  for (let i = 1; i < values.length; i++) {
    const v = values[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const range = max - min || 1;
  const scale = SPARK_CHARS.length - 1;
  let out = '';
  for (let i = 0; i < values.length; i++) {
    const idx = Math.round(((values[i] - min) / range) * scale);
    const clamped = Math.max(0, Math.min(scale, idx));
    out += SPARK_CHARS[clamped];
  }
  return out;
}

/**
 * @param {ReadonlyArray<{ hz: number, power: number }>} filtered
 * @returns {string[]}
 */
function renderTenHzBars(filtered) {
  /** @type {Array<{ lo: number, hi: number, power: number }>} */
  const barLines = [];
  let maxBarPower = 1e-12;
  for (let lo = 0; lo < 120; lo += 10) {
    const hi = lo + 10;
    let power = 0;
    for (let i = 0; i < filtered.length; i++) {
      const b = filtered[i];
      if (b.hz >= lo && b.hz < hi) power += b.power;
    }
    if (power > maxBarPower) maxBarPower = power;
    barLines.push({ lo, hi, power });
  }

  return barLines.map((b) => {
    const width = Math.round((b.power / maxBarPower) * 24);
    const bar = width > 0 ? '\u2588'.repeat(width) : '\u00b7';
    const label = `${String(b.lo).padStart(3)}\u2013${String(b.hi).padStart(3)} Hz`;
    return `  ${label} | ${bar.padEnd(24)} | ${b.power.toExponential(2)}`;
  });
}

/**
 * Render an ASCII sparkline and 10 Hz band bar chart (or a deterministic WITHHELD notice).
 *
 * @param {SignalReport} report
 * @returns {string}
 */
export function spectrumAscii(report) {
  const e4 = report.evidence.find((e) => e.id === 'E4');
  if (!e4 || e4.value === null || report.spectrum.length === 0) {
    return [
      'Spectrum: WITHHELD',
      '  E4 is null \u2014 spectrum withheld for short, irregular, slow, or flat captures.',
      '  Reason: gaps > 0, jitter > 2%, duration < 1s, or sample rate < 120 Hz (see E5/E6).',
      '  No ASCII spectrum rendered. Recapture with regular timestamps before interpreting 50 Hz band.',
      '  Withheld-spectrum warning: E4 is null \u2014 no spectrum available.',
    ].join('\n');
  }

  const filtered = report.spectrum.filter((b) => b.hz <= 120);
  const targetCols = 60;
  const bucketSize = Math.max(1, Math.ceil(filtered.length / targetCols));
  /** @type {number[]} */
  const buckets = [];
  for (let i = 0; i < filtered.length; i += bucketSize) {
    const end = Math.min(filtered.length, i + bucketSize);
    let maxP = filtered[i].power;
    for (let j = i + 1; j < end; j++) {
      if (filtered[j].power > maxP) maxP = filtered[j].power;
    }
    buckets.push(maxP);
  }

  let peak = filtered[0];
  for (let i = 1; i < filtered.length; i++) {
    if (filtered[i].power > peak.power) peak = filtered[i];
  }

  const resolution =
    report.spectrum.length > 1
      ? report.spectrum[1].hz - report.spectrum[0].hz
      : report.fs / (report.spectrum.length * 2);

  return [
    `Spectrum (Hann-windowed ${report.spectrum.length * 2 - 2} -point FFT, ${resolution.toFixed(3)} Hz resolution):`,
    '  Sparkline 0\u2013120 Hz:',
    `  ${sparkline(buckets)}`,
    `  ${'0 Hz'.padEnd(8)}${'60 Hz'.padStart(28)}${'120 Hz'.padStart(26)}`,
    `  Peak: ${peak.hz.toFixed(3)} Hz (power ${peak.power.toExponential(3)})`,
    '  Bars (10 Hz bins, 0\u2013120 Hz):',
    ...renderTenHzBars(filtered),
    `  E4 48\u201352 Hz band share: ${e4.value.toFixed(3)} %`,
  ].join('\n');
}

/**
 * Render the primary deterministic ASCII evidence ledger report.
 *
 * @param {SignalReport} report
 * @param {string} sourceLabel
 * @returns {string}
 */
export function renderReport(report, sourceLabel) {
  const lines = [
    '='.repeat(72),
    ' SignalProof Bench Inspector \u2014 Evidence Ledger',
    '='.repeat(72),
    ` Source   : ${sourceLabel}`,
    ` Samples  : ${report.samples}  |  fs: ${report.fs.toFixed(3)} Hz  |  Duration: ${report.duration.toFixed(3)} s`,
    ` Rails    : ${report.railMin} V to ${report.railMax} V`,
    '',
    'Evidence Ledger (E1\u2013E6):',
  ];

  const headers = ['ID', 'Label', 'Value', 'Unit', 'Method'];
  const colWidths = [4, 22, 12, 6, 55];
  const tableRows = report.evidence.map((e) => {
    const val = fmtValueForEvidence(e);
    const method = e.method.length > 55 ? `${e.method.slice(0, 52)}...` : e.method;
    return [e.id, e.label, val, e.unit, method];
  });
  lines.push(renderTable(headers, tableRows, colWidths), '', 'Evidence Methods (full):');

  for (const e of report.evidence) {
    const val = fmtValueForEvidence(e);
    lines.push(`  ${e.id} ${e.label}: ${val} ${e.value === null ? '' : e.unit} \u2014 ${e.method}`);
  }

  lines.push('', 'Findings (deterministic):');
  if (report.findings.length === 0) {
    lines.push('  (none)');
  } else {
    for (const f of report.findings) {
      lines.push(`  - ${f.id} [${f.severity}] ${f.title}`);
      lines.push(`    evidence: ${f.evidence.join(', ')}`);
      lines.push(`    next: ${f.next}`);
    }
  }

  lines.push('', spectrumAscii(report), '', 'Limits:');
  for (const lim of report.limits) {
    lines.push(`  \u2022 ${lim}`);
  }
  lines.push('='.repeat(72));
  return lines.join('\n');
}

/**
 * Render the side-by-side comparison ASCII table.
 *
 * @param {CliComparisonResult} comparison
 * @param {string} primaryLabel
 * @param {string} referenceLabel
 * @returns {string}
 */
export function renderComparison(comparison, primaryLabel, referenceLabel) {
  const lines = [
    '',
    '='.repeat(72),
    ' Comparison \u2014 Primary vs Reference (deterministic E1-E6 deltas)',
    '='.repeat(72),
    ` Primary   : ${primaryLabel}`,
    ` Reference : ${referenceLabel}`,
    '',
  ];

  const headers = ['ID', 'Label', 'Primary', 'Reference', 'Delta', 'Unit'];
  const colWidths = [4, 22, 12, 12, 12, 6];
  const rows = comparison.evidence.map((e) => {
    const primaryVal = e.primary !== undefined ? e.primary : e.after;
    const referenceVal = e.reference !== undefined ? e.reference : e.before;
    const primaryStr = fmtValueForEvidence({ id: e.id, unit: e.unit, value: primaryVal });
    const referenceStr = fmtValueForEvidence({ id: e.id, unit: e.unit, value: referenceVal });
    return [e.id, e.label, primaryStr, referenceStr, fmtDelta(e.id, e.delta), e.unit];
  });
  lines.push(renderTable(headers, rows, colWidths), '');

  lines.push(` Cleared findings (in reference, not in primary): ${comparison.cleared.length ? comparison.cleared.join(', ') : '(none)'}`);
  lines.push(` Added findings (in primary, not in reference): ${comparison.added.length ? comparison.added.join(', ') : '(none)'}`);
  lines.push('');

  if (comparison.comparabilityWarning) {
    lines.push(` Comparability warning: ${comparison.comparabilityWarning}`, '');
  }
  if (comparison.notice) {
    lines.push(` Notice: ${comparison.notice}`, '');
  }
  lines.push('='.repeat(72));
  return lines.join('\n');
}

/**
 * Render the optional AI explanation block in ASCII format.
 *
 * @param {ExplanationResult | null} explanation
 * @returns {string}
 */
export function renderExplanationAscii(explanation) {
  const lines = [
    '',
    'Meta Muse Spark Open Explanation:',
    '-'.repeat(72),
  ];
  if (!explanation) {
    lines.push('  (no explanation)');
  } else if (explanation.status === 'live') {
    lines.push(`  Status   : live (${explanation.provider} ${explanation.model})`);
    lines.push(`  Summary  : ${explanation.summary}`);
    lines.push(`  Evidence : ${explanation.evidenceIds.join(', ')}`);
    lines.push(`  Findings : ${explanation.findingIds.join(', ')}`);
    lines.push(`  Uncertainty: ${explanation.uncertainty}`);
    if (explanation.usage) lines.push(`  Usage    : ${JSON.stringify(explanation.usage)}`);
    if (explanation.notice) lines.push(`  Notice   : ${explanation.notice}`);
  } else if (explanation.status === 'unconfigured' || explanation.status === 'unavailable') {
    lines.push(`  Status   : ${explanation.status}`);
    lines.push(`  Message  : ${explanation.message}`);
  } else {
    lines.push(`  Status   : ${explanation.status}`);
    lines.push(`  Detail   : ${JSON.stringify(explanation, null, 2)}`);
  }
  lines.push('-'.repeat(72));
  return lines.join('\n');
}

/**
 * @param {{ demoKind: DemoKind | null, filePath: string | null, fs: number }} spec
 * @param {(path: string) => Promise<string>} readText
 * @param {(msg: string) => void} stderr
 * @returns {Promise<{ ok: true, rows: SignalRow[], label: string } | { ok: false }>}
 */
async function loadSignalCapture(spec, readText, stderr) {
  if (spec.demoKind) {
    const n = Math.max(64, Math.min(32768, Math.round(spec.fs * 4)));
    const rows = demo(spec.demoKind, { fs: spec.fs, n, amplitude: 0.32 });
    return {
      ok: true,
      rows,
      label: `Synthetic / ${spec.demoKind} (demo=${spec.demoKind}, fs=${spec.fs} Hz, ${rows.length} samples)`,
    };
  }
  const rawPath = /** @type {string} */ (spec.filePath);
  const resolvedPath = resolve(rawPath);
  let text;
  try {
    text = await readText(resolvedPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderr(`Error: cannot read file '${rawPath}': ${msg}`);
    return { ok: false };
  }
  try {
    const rows = parseCSV(text);
    return {
      ok: true,
      rows,
      label: `File / ${rawPath} (${rows.length} samples)`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderr(`CSV error: ${msg}`);
    return { ok: false };
  }
}

/**
 * Execute the CLI workflow and return an OS exit status (`0` success, `1` error).
 *
 * @param {readonly string[]} [argv=process.argv]
 * @param {CliRuntimeDeps} [deps={}]
 * @returns {Promise<number>}
 */
export async function runCli(argv = process.argv, deps = {}) {
  const stdout = deps.stdout ?? ((line) => console.log(line));
  const stderr = deps.stderr ?? ((line) => console.error(line));
  const readText = deps.readText ?? ((filePath) => readFile(filePath, 'utf8'));
  const explainFn = deps.explainFn ?? ((rep, lang) => explain(rep, lang));

  /** @type {CliOptions} */
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderr(`Error: ${msg}`);
    stderr("Run 'node cli.mjs --help' for usage.");
    return 1;
  }

  if (opts.help) {
    stdout(getHelpText());
    return 0;
  }

  const primaryCapture = await loadSignalCapture({ demoKind: opts.demo, filePath: opts.file, fs: opts.fs }, readText, stderr);
  if (!primaryCapture.ok) return 1;

  /** @type {SignalReport} */
  let report;
  try {
    report = analyze(primaryCapture.rows, { railMin: opts.railMin, railMax: opts.railMax });
  } catch (err) {
    stderr(`Analyze error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  /** @type {SignalReport | null} */
  let compareReport = null;
  /** @type {string | null} */
  let compareSourceLabel = null;
  /** @type {CliComparisonResult | null} */
  let comparison = null;

  if (opts.compare || opts.compareDemo) {
    const refCapture = await loadSignalCapture({ demoKind: opts.compareDemo, filePath: opts.compare, fs: opts.fs }, readText, stderr);
    if (!refCapture.ok) return 1;
    compareSourceLabel = refCapture.label;

    try {
      compareReport = analyze(refCapture.rows, { railMin: opts.railMin, railMax: opts.railMax });
    } catch (err) {
      stderr(`Analyze error (reference): ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }

    try {
      comparison = buildComparison(compareReport, report);
    } catch (err) {
      stderr(`Comparison error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  /** @type {ExplanationResult | null} */
  let explanation = null;
  if (opts.explain) {
    try {
      explanation = await explainFn(report, opts.lang);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      explanation = { status: 'unavailable', message: msg.slice(0, 200) };
    }
  }

  if (opts.json) {
    /** @type {Record<string, unknown>} */
    const out = { report, source: primaryCapture.label };
    if (comparison) {
      out.comparison = comparison;
      out.referenceReport = compareReport;
      out.referenceSource = compareSourceLabel;
      out.primarySource = primaryCapture.label;
      out.deltas = Object.fromEntries(comparison.evidence.map((e) => [e.id, e.delta === null ? 'WITHHELD' : e.delta]));
    }
    out.explanation = opts.explain ? explanation : { status: 'not-requested' };
    stdout(JSON.stringify(out, null, 2));
    return 0;
  }

  stdout(renderReport(report, primaryCapture.label));
  if (comparison && compareSourceLabel) {
    stdout(renderComparison(comparison, primaryCapture.label, compareSourceLabel));
  }
  if (opts.explain) {
    stdout(renderExplanationAscii(explanation));
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const exitCode = await runCli(process.argv);
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}
