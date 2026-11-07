// @ts-check
// All signal measurements run without a model or network request.

/**
 * @typedef {[number, number]} SignalRow
 * @typedef {'healthy' | 'hum' | 'clipping' | 'gaps' | 'flat'} DemoKind
 * @typedef {'issue' | 'unknown' | 'pass'} FindingSeverity
 * @typedef {'E1' | 'E2' | 'E3' | 'E4' | 'E5' | 'E6'} EvidenceId
 *
 * @typedef {object} DemoOptions
 * @property {number} [fs=250]
 * @property {number} [n=1000]
 * @property {number} [amplitude=0.32]
 *
 * @typedef {object} AnalyzeOptions
 * @property {number} [railMin=0]
 * @property {number} [railMax=3.3]
 *
 * @typedef {object} SpectrumBin
 * @property {number} hz
 * @property {number} power
 *
 * @typedef {object} SpectrumResult
 * @property {number} n
 * @property {number} resolutionHz
 * @property {SpectrumBin[]} bins
 *
 * @typedef {object} Finding
 * @property {string} id
 * @property {string} title
 * @property {FindingSeverity} severity
 * @property {EvidenceId[]} evidence
 * @property {string} next
 *
 * @typedef {object} EvidenceItem
 * @property {EvidenceId} id
 * @property {string} label
 * @property {number | null} value
 * @property {string} unit
 * @property {string} method
 *
 * @typedef {object} SpectralWindow
 * @property {boolean} available
 * @property {number} samples
 * @property {number} candidateSamples
 * @property {number} binSpacingHz
 * @property {number} coveragePct
 *
 * @typedef {object} SignalReport
 * @property {number} schemaVersion
 * @property {number} samples
 * @property {number} fs
 * @property {number} duration
 * @property {number} railMin
 * @property {number} railMax
 * @property {Finding[]} findings
 * @property {EvidenceItem[]} evidence
 * @property {SpectrumBin[]} spectrum
 * @property {SpectralWindow} spectralWindow
 * @property {string[]} limits
 */

export const LIMIT = 32768;

const MAX_CSV_CHARS = 2_000_000;
const MIN_SAMPLES = 64;
const MAX_RAIL_ABS = 1_000_000;

/** @type {ReadonlySet<string>} */
const DEMO_KINDS = new Set(['healthy', 'hum', 'clipping', 'gaps', 'flat']);

/** @type {readonly string[]} */
const REPORT_LIMITS = Object.freeze([
  'Engineering prototype for low-voltage bench signals. No medical diagnosis or hardware control.',
  'Thresholds are heuristics. Flags do not establish root cause.',
  'FFT uses only the first power-of-two block. Later changes may be missed. Bin spacing does not equal physical frequency resolving power.',
  'Synthetic evaluation does not establish performance on real hardware.',
]);

/**
 * @param {unknown} value
 * @returns {value is number}
 */
export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {ArrayLike<number>} values
 * @param {number} [count=values.length]
 * @returns {number}
 */
function meanPrefix(values, count = values.length) {
  let sum = 0;
  for (let i = 0; i < count; i++) {
    sum += values[i];
  }
  return sum / count;
}

/**
 * @param {Float64Array} values
 * @returns {number}
 */
function medianFloat64(values) {
  const sorted = Float64Array.from(values).sort();
  const mid = sorted.length >> 1;
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Parse a `time_s,value` CSV text payload into validated `[time_s, value]` sample rows.
 *
 * @param {string} text
 * @returns {SignalRow[]}
 */
export function parseCSV(text) {
  if (typeof text !== 'string' || text.length > MAX_CSV_CHARS) {
    throw new Error('CSV must be text under 2 MB.');
  }
  const lines = text.replace(/^\uFEFF/, '').trim().split(/\r\n|\n|\r/);
  if (lines.shift()?.trim() !== 'time_s,value') {
    throw new Error('Use the exact CSV header: time_s,value');
  }
  if (lines.length < MIN_SAMPLES || lines.length > LIMIT) {
    throw new Error(`Use ${MIN_SAMPLES} to ${LIMIT} samples.`);
  }
  return lines.map((line, i) => {
    const cols = line.split(',');
    if (cols.length !== 2 || cols[0].trim() === '' || cols[1].trim() === '') {
      throw new Error(`Invalid CSV row ${i + 2}.`);
    }
    const time = Number(cols[0]);
    const val = Number(cols[1]);
    if (!isFiniteNumber(time) || !isFiniteNumber(val)) {
      throw new Error(`Non-numeric CSV row ${i + 2}.`);
    }
    return /** @type {SignalRow} */ ([time, val]);
  });
}

/**
 * Serialize `[time_s, value]` rows to canonical CSV format.
 *
 * @param {ReadonlyArray<SignalRow>} rows
 * @returns {string}
 */
export function toCSV(rows) {
  if (!Array.isArray(rows)) {
    throw new Error('Rows must be an array of [time_s, value] pairs.');
  }
  const serialized = rows.map((row, idx) => {
    if (!Array.isArray(row) || row.length !== 2 || !isFiniteNumber(row[0]) || !isFiniteNumber(row[1])) {
      throw new Error(`Row ${idx} requires finite numeric time and value.`);
    }
    return `${row[0]},${row[1]}`;
  });
  return `time_s,value\n${serialized.join('\n')}\n`;
}

/**
 * Generate deterministic synthetic signal captures for workbench presets and tests.
 *
 * @param {DemoKind | string} [kind='healthy']
 * @param {DemoOptions} [options={}]
 * @returns {SignalRow[]}
 */
export function demo(kind = 'healthy', options = {}) {
  if (!DEMO_KINDS.has(kind)) {
    throw new Error('Unknown demo.');
  }
  if (!isPlainObject(options)) {
    throw new Error('Demo options must be an object.');
  }
  const { fs = 250, n = 1000, amplitude = 0.32 } = options;
  if (!isFiniteNumber(fs) || fs <= 0) {
    throw new Error('Demo sample rate (fs) must be a positive finite number.');
  }
  if (!isFiniteNumber(n) || !Number.isInteger(n) || n < 1) {
    throw new Error('Demo sample count (n) must be a positive integer.');
  }
  if (!isFiniteNumber(amplitude) || amplitude < 0) {
    throw new Error('Demo amplitude must be a non-negative finite number.');
  }

  /** @type {SignalRow[]} */
  const rows = [];
  for (let i = 0; i < n; i++) {
    if (kind === 'gaps' && i >= 400 && i < 430) continue;
    const t = i / fs;
    const base = amplitude * Math.sin(2 * Math.PI * 12 * t) + 0.08 * Math.sin(2 * Math.PI * 23 * t);
    let v = 1.65 + base;
    if (kind === 'hum') v += 0.55 * Math.sin(2 * Math.PI * 50 * t);
    if (kind === 'clipping') v = Math.max(0, Math.min(3.3, 1.65 + 2.3 * Math.sin(2 * Math.PI * 12 * t)));
    if (kind === 'flat') v = 1.65;
    rows.push([t, v]);
  }
  return rows;
}

/**
 * Compute Hann-windowed radix-2 Cooley-Tukey power spectrum over the largest leading power-of-two block.
 *
 * @param {ReadonlyArray<number> | Float64Array} values
 * @param {number} fs
 * @returns {SpectrumResult}
 */
export function spectrum(values, fs) {
  if ((!Array.isArray(values) && !(values instanceof Float64Array)) || values.length < 2) {
    throw new Error('Spectrum requires at least 2 finite samples.');
  }
  if (!isFiniteNumber(fs) || fs <= 0) {
    throw new Error('Spectrum sample rate (fs) must be a positive finite number.');
  }
  for (let i = 0; i < values.length; i++) {
    if (!isFiniteNumber(values[i])) {
      throw new Error('Spectrum requires finite numeric sample values.');
    }
  }

  const n = 2 ** Math.floor(Math.log2(values.length));
  const dc = meanPrefix(values, n);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const windowScale = (2 * Math.PI) / (n - 1);

  for (let i = 0; i < n; i++) {
    re[i] = (values[i] - dc) * (0.5 - 0.5 * Math.cos(windowScale * i));
  }

  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tmp = re[i];
      re[i] = re[j];
      re[j] = tmp;
    }
  }

  for (let len = 2; len <= n; len *= 2) {
    const half = len >> 1;
    const angleStep = (-2 * Math.PI) / len;
    for (let j = 0; j < half; j++) {
      const angle = angleStep * j;
      const cw = Math.cos(angle);
      const sw = Math.sin(angle);
      for (let base = 0; base < n; base += len) {
        const k = base + j;
        const l = k + half;
        const r = re[l] * cw - im[l] * sw;
        const q = re[l] * sw + im[l] * cw;
        re[l] = re[k] - r;
        im[l] = im[k] - q;
        re[k] += r;
        im[k] += q;
      }
    }
  }

  const norm = n * n;
  const resolutionHz = fs / n;
  const binCount = (n >> 1) + 1;
  /** @type {SpectrumBin[]} */
  const bins = new Array(binCount);
  for (let i = 0; i < binCount; i++) {
    bins[i] = {
      hz: i * resolutionHz,
      power: (re[i] * re[i] + im[i] * im[i]) / norm,
    };
  }
  return { n, resolutionHz, bins };
}

/**
 * @param {unknown} rows
 * @param {unknown} options
 * @returns {{ validRows: SignalRow[], railMin: number, railMax: number, span: number }}
 */
function validateCaptureInputs(rows, options) {
  if (!Array.isArray(rows) || rows.length < MIN_SAMPLES || rows.length > LIMIT) {
    throw new Error(`Use ${MIN_SAMPLES} to ${LIMIT} samples.`);
  }
  if (options !== undefined && !isPlainObject(options)) {
    throw new Error('Analysis options must be an object.');
  }
  const opts = /** @type {AnalyzeOptions} */ (options ?? {});
  const railMin = opts.railMin ?? 0;
  const railMax = opts.railMax ?? 3.3;

  if (
    !isFiniteNumber(railMin) ||
    !isFiniteNumber(railMax) ||
    railMin >= railMax ||
    Math.max(Math.abs(railMin), Math.abs(railMax)) > MAX_RAIL_ABS
  ) {
    throw new Error('Declare finite ADC rails within +/- 1,000,000 V, with minimum below maximum.');
  }

  const span = railMax - railMin;
  if (!isFiniteNumber(span) || span <= 0) {
    throw new Error('Values exceed declared ADC range. Check units and rails.');
  }

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!Array.isArray(r) || r.length !== 2 || !isFiniteNumber(r[0]) || !isFiniteNumber(r[1])) {
      throw new Error('Each sample needs finite numeric time and value.');
    }
  }

  return { validRows: /** @type {SignalRow[]} */ (rows), railMin, railMax, span };
}

/**
 * @param {ReadonlyArray<SignalRow>} rows
 * @returns {{ step: number, fs: number, duration: number, gaps: number, jitter: number }}
 */
function computeTimingMetrics(rows) {
  const intervalCount = rows.length - 1;
  const dt = new Float64Array(intervalCount);
  for (let i = 0; i < intervalCount; i++) {
    const delta = rows[i + 1][0] - rows[i][0];
    if (delta <= 0) {
      throw new Error('Timestamps must strictly increase.');
    }
    dt[i] = delta;
  }

  const step = medianFloat64(dt);
  const fs = 1 / step;
  if (!isFiniteNumber(fs)) {
    throw new Error('Values exceed declared ADC range. Check units and rails.');
  }

  const gapThreshold = 1.5 * step;
  let gaps = 0;
  let retainedCount = 0;
  let sqJitterSum = 0;
  for (let i = 0; i < intervalCount; i++) {
    const d = dt[i];
    if (d > gapThreshold) {
      gaps++;
    } else {
      const diff = d - step;
      sqJitterSum += diff * diff;
      retainedCount++;
    }
  }

  const jitter = retainedCount > 0 ? Math.sqrt(sqJitterSum / retainedCount) / step : 0;
  const duration = rows[rows.length - 1][0] - rows[0][0];
  return { step, fs, duration, gaps, jitter };
}

/**
 * @param {ReadonlyArray<SignalRow>} rows
 * @param {number} railMin
 * @param {number} railMax
 * @param {number} span
 * @returns {{ values: Float64Array, dc: number, rms: number, clippingPct: number }}
 */
function computeAmplitudeMetrics(rows, railMin, railMax, span) {
  const count = rows.length;
  const values = new Float64Array(count);
  const minAllowed = railMin - span * 0.01;
  const maxAllowed = railMax + span * 0.01;
  const clipLower = railMin + 0.005 * span;
  const clipUpper = railMax - 0.005 * span;

  let sum = 0;
  let clipped = 0;
  for (let i = 0; i < count; i++) {
    const v = rows[i][1];
    if (v < minAllowed || v > maxAllowed) {
      throw new Error('Values exceed declared ADC range. Check units and rails.');
    }
    values[i] = v;
    sum += v;
    if (v <= clipLower || v >= clipUpper) {
      clipped++;
    }
  }

  const dc = sum / count;
  let sqDevSum = 0;
  for (let i = 0; i < count; i++) {
    const dev = values[i] - dc;
    sqDevSum += dev * dev;
  }

  const rms = Math.sqrt(sqDevSum / count);
  const clippingPct = (100 * clipped) / count;
  return { values, dc, rms, clippingPct };
}

/**
 * @param {Float64Array} values
 * @param {number} fs
 * @param {number} duration
 * @param {number} gaps
 * @param {number} jitter
 * @returns {{ fftValid: boolean, fftSamples: number, resolutionHz: number, fft: SpectrumResult | null, linePowerPct: number | null }}
 */
function computeSpectralMetrics(values, fs, duration, gaps, jitter) {
  const fftSamples = 2 ** Math.floor(Math.log2(values.length));
  const resolutionHz = fs / fftSamples;
  // The retained FFT block must itself span a one-second window.
  const fftValid = gaps === 0 && jitter <= 0.02 && duration >= 1 && fs >= 120 && resolutionHz <= 1 + 1e-9;
  const fft = fftValid ? spectrum(values, fs) : null;

  let linePowerPct = null;
  if (fft) {
    const upperBandHz = Math.min(200, fs / 2);
    let total = 0;
    let line = 0;
    for (let i = 0; i < fft.bins.length; i++) {
      const bin = fft.bins[i];
      if (bin.hz >= 5 && bin.hz <= upperBandHz) total += bin.power;
      if (bin.hz >= 48 && bin.hz <= 52) line += bin.power;
    }
    if (total > 1e-18) {
      linePowerPct = (100 * line) / total;
    }
  }

  return { fftValid, fftSamples, resolutionHz, fft, linePowerPct };
}

/**
 * @param {{ clippingPct: number, gaps: number, jitter: number, linePowerPct: number | null, rms: number, span: number, fftValid: boolean }} params
 * @returns {Finding[]}
 */
function buildFindings({ clippingPct, gaps, jitter, linePowerPct, rms, span, fftValid }) {
  /** @type {Finding[]} */
  const findings = [];
  if (clippingPct >= 1) {
    findings.push({
      id: 'clipping',
      title: 'Samples approach the ADC rails',
      severity: 'issue',
      evidence: ['E3'],
      next: 'Reduce input gain on a low-voltage test source, then capture again.',
    });
  }
  if (gaps > 0 || jitter > 0.02) {
    findings.push({
      id: 'timing',
      title: 'Capture timing needs attention',
      severity: 'issue',
      evidence: ['E5'],
      next: 'Check timestamp generation and the acquisition buffer. Recapture before interpreting the spectrum.',
    });
  }
  if (linePowerPct !== null && linePowerPct >= 15) {
    findings.push({
      id: 'hum',
      title: 'Strong energy near 50 Hz',
      severity: 'issue',
      evidence: ['E4'],
      next: 'Compare a battery-powered low-voltage test capture with this recording. Check reference and cable routing.',
    });
  }
  if (rms < span * 0.0001) {
    findings.push({
      id: 'flat',
      title: 'Almost no AC variation',
      severity: 'issue',
      evidence: ['E2'],
      next: 'Check the test source and acquisition path with a known low-voltage signal.',
    });
  }
  if (!fftValid) {
    findings.push({
      id: 'spectrum-unavailable',
      title: 'Spectrum withheld',
      severity: 'unknown',
      evidence: ['E5', 'E6'],
      next: 'Use regular timestamps, at least 120 Hz, and enough samples for a retained power-of-two FFT block with bin spacing at most 1 Hz. Capture at least 1 second.',
    });
  }
  if (findings.length === 0) {
    findings.push({
      id: 'no-flags',
      title: 'No configured signal-quality flags',
      severity: 'pass',
      evidence: ['E2', 'E3', 'E4', 'E5'],
      next: 'Compare against a calibrated reference capture. This result does not validate the sensor.',
    });
  }
  return findings;
}

/**
 * @param {{ dc: number, rms: number, clippingPct: number, linePowerPct: number | null, fft: SpectrumResult | null, sampleCount: number, gaps: number, jitter: number, duration: number, fs: number }} params
 * @returns {EvidenceItem[]}
 */
function buildEvidence({ dc, rms, clippingPct, linePowerPct, fft, sampleCount, gaps, jitter, duration, fs }) {
  const e4Method = fft
    ? `Hann-windowed ${fft.n}-point FFT, first ${fft.n} of ${sampleCount} samples. Band power / 5 Hz to min(200 Hz, Nyquist) power. Bin spacing ${fft.resolutionHz.toFixed(3)} Hz. Flag threshold: 15%.${linePowerPct === null ? ' Band share undefined: insufficient AC power.' : ''}`
    : 'Withheld: timing, duration, sample rate, or retained FFT bin-spacing conditions not met.';

  return [
    { id: 'E1', label: 'DC mean', value: dc, unit: 'V', method: 'Arithmetic mean of the supplied values.' },
    { id: 'E2', label: 'AC RMS', value: rms, unit: 'V', method: 'Square root of mean squared deviation from the DC mean.' },
    { id: 'E3', label: 'Near-rail samples', value: clippingPct, unit: '%', method: 'Samples within 0.5% of either declared ADC rail. Flag threshold: 1%.' },
    { id: 'E4', label: '48–52 Hz band share', value: linePowerPct, unit: '%', method: e4Method },
    { id: 'E5', label: 'Observed timing gaps', value: gaps, unit: 'gaps', method: `Intervals > 1.5 × median interval. Relative RMS jitter excluding gaps: ${(jitter * 100).toFixed(3)}%. No packet-loss claim.` },
    { id: 'E6', label: 'Capture duration', value: duration, unit: 's', method: `${sampleCount} supplied samples. Sample rate inferred from median timestamp interval: ${fs.toFixed(3)} Hz.` },
  ];
}

/**
 * Run deterministic time-domain and spectral signal quality analysis on `[time_s, value]` samples.
 *
 * @param {ReadonlyArray<SignalRow>} rows
 * @param {AnalyzeOptions} [options={}]
 * @returns {SignalReport}
 */
export function analyze(rows, options = {}) {
  const { validRows, railMin, railMax, span } = validateCaptureInputs(rows, options);
  const { fs, duration, gaps, jitter } = computeTimingMetrics(validRows);
  const { values, dc, rms, clippingPct } = computeAmplitudeMetrics(validRows, railMin, railMax, span);
  const { fftValid, fftSamples, resolutionHz, fft, linePowerPct } = computeSpectralMetrics(values, fs, duration, gaps, jitter);

  const findings = buildFindings({ clippingPct, gaps, jitter, linePowerPct, rms, span, fftValid });
  const evidence = buildEvidence({
    dc,
    rms,
    clippingPct,
    linePowerPct,
    fft,
    sampleCount: validRows.length,
    gaps,
    jitter,
    duration,
    fs,
  });

  return {
    schemaVersion: 1,
    samples: validRows.length,
    fs,
    duration,
    railMin,
    railMax,
    findings,
    evidence,
    spectrum: fft ? fft.bins : [],
    spectralWindow: {
      available: fftValid,
      samples: fftValid ? fftSamples : 0,
      candidateSamples: fftSamples,
      binSpacingHz: resolutionHz,
      coveragePct: fftValid ? (100 * fftSamples) / validRows.length : 0,
    },
    limits: [...REPORT_LIMITS],
  };
}
