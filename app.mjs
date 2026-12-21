// @ts-check
import { analyze, demo, parseCSV, toCSV } from './engine.mjs';
import { compareReports } from './comparison.mjs';

/**
 * @typedef {import('./engine.mjs').SignalRow} SignalRow
 * @typedef {import('./engine.mjs').SignalReport} SignalReport
 * @typedef {import('./engine.mjs').DemoKind} DemoKind
 * @typedef {import('./comparison.mjs').EvidenceDelta} EvidenceDelta
 *
 * @typedef {object} PlotOptions
 * @property {boolean} [spectral=false]
 * @property {boolean} [empty=false]
 *
 * @typedef {object} CanvasPlotBounds
 * @property {number} railMin
 * @property {number} railMax
 * @property {number} fs
 */

/**
 * Format a numeric reading or `null` (`Unavailable`) for UI display.
 *
 * @param {number | null | undefined} value
 * @returns {string}
 */
export function fmtMetric(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return 'Unavailable';
  }
  return Number(value).toLocaleString('en-US', { maximumFractionDigits: 3 });
}

/**
 * Compute maximum Y coordinate across `[x, y]` points in O(N) time and O(1) stack space.
 * Prevents `RangeError: Maximum call stack size exceeded` on >100k sample arrays.
 *
 * @param {ReadonlyArray<readonly [number, number]>} points
 * @param {number} [floor=1e-16]
 * @returns {number}
 */
export function maxPointValue(points, floor = 1e-16) {
  let maxVal = floor;
  for (let i = 0; i < points.length; i++) {
    const val = points[i][1];
    if (val > maxVal) {
      maxVal = val;
    }
  }
  return maxVal;
}

/**
 * Select the leading <= 0.7s voltage trace window for time-domain canvas rendering.
 *
 * @param {ReadonlyArray<SignalRow>} rows
 * @param {number} duration
 * @returns {SignalRow[]}
 */
export function selectTraceWindow(rows, duration) {
  if (rows.length === 0) return [];
  const limitTime = rows[0][0] + Math.min(0.7, duration);
  return rows.filter((r) => r[0] <= limitTime);
}

/**
 * Select 0-120 Hz spectral bins as `[hz, power]` tuples for canvas plotting.
 *
 * @param {SignalReport} report
 * @returns {SignalRow[]}
 */
export function selectSpectrumPoints(report) {
  return report.spectrum.filter((b) => b.hz <= 120).map((b) => /** @type {SignalRow} */ ([b.hz, b.power]));
}

/**
 * Format a comparison evidence delta row for the UI table.
 *
 * @param {EvidenceDelta} item
 * @returns {[string, string, string, string]}
 */
export function formatComparisonRow(item) {
  /** @param {number | null} val */
  const formatVal = (val) => (val === null ? 'Unavailable' : `${fmtMetric(val)} ${item.unit}`);
  const unitLabel = item.unit === '%' ? 'percentage points' : item.unit;
  const deltaStr =
    item.delta === null
      ? 'Unavailable'
      : `${item.delta > 0 ? '+' : ''}${fmtMetric(item.delta)} ${unitLabel}`;
  return [item.label, formatVal(item.before), formatVal(item.after), deltaStr];
}

/**
 * Format token usage telemetry string when present on an explanation payload.
 *
 * @param {Record<string, any> | null | undefined} usage
 * @param {number | undefined} durationSeconds
 * @returns {string | null}
 */
export function formatTelemetryLine(usage, durationSeconds) {
  if (!usage?.total_tokens) return null;
  const reasoningTokens =
    usage.completion_tokens_details?.reasoning_tokens ??
    usage.output_tokens_details?.reasoning_tokens;
  const durSuffix = durationSeconds ? ` · ${durationSeconds}s` : '';
  const reasonSuffix = reasoningTokens ? ` (${reasoningTokens} reasoning tokens)` : '';
  return `Telemetry: ${usage.total_tokens} total tokens${reasonSuffix}${durSuffix}`;
}

/**
 * Render a 2D signal trace or spectral plot onto an HTML5 canvas context.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {ReadonlyArray<readonly [number, number]>} points
 * @param {CanvasPlotBounds} bounds
 * @param {PlotOptions} [options={}]
 * @param {number} [dpr=1]
 */
export function plotCanvas(canvas, points, bounds, { spectral = false, empty = false } = {}, dpr = 1) {
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.scale(dpr, dpr);
  const w = rect.width;
  const h = rect.height;
  const pad = 35;

  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = spectral ? '#c9d8e4' : '#36536c';
  ctx.lineWidth = 0.6;
  for (let i = 1; i < 6; i++) {
    ctx.beginPath();
    ctx.moveTo(pad + ((w - pad - 10) * i) / 6, 10);
    ctx.lineTo(pad + ((w - pad - 10) * i) / 6, h - 22);
    ctx.stroke();
  }
  for (let i = 0; i < 4; i++) {
    const yGrid = 12 + ((h - 40) * i) / 3;
    ctx.beginPath();
    ctx.moveTo(pad, yGrid);
    ctx.lineTo(w - 10, yGrid);
    ctx.stroke();
  }

  if (empty || points.length === 0) {
    ctx.fillStyle = '#536779';
    ctx.font = '12px Segoe UI';
    ctx.fillText('Spectrum withheld. See the evidence ledger.', pad, h / 2);
    return;
  }

  const xmin = points[0][0];
  const xmax = points[points.length - 1][0];
  const ymin = spectral ? 0 : bounds.railMin;
  const ymax = spectral ? maxPointValue(points, 1e-16) : bounds.railMax;
  const xSpan = xmax - xmin || 1;
  const ySpan = ymax - ymin || 1;

  /** @param {number} v */
  const xCoord = (v) => pad + ((v - xmin) / xSpan) * (w - pad - 10);
  /** @param {number} v */
  const yCoord = (v) => h - 23 - ((v - ymin) / ySpan) * (h - 35);

  ctx.strokeStyle = spectral ? '#2166a2' : '#a1d4fa';
  ctx.lineWidth = spectral ? 1.8 : 1.2;
  ctx.beginPath();
  const gapLimit = 1.5 / bounds.fs;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (i === 0 || (!spectral && p[0] - points[i - 1][0] > gapLimit)) {
      ctx.moveTo(xCoord(p[0]), yCoord(p[1]));
    } else {
      ctx.lineTo(xCoord(p[0]), yCoord(p[1]));
    }
  }
  ctx.stroke();

  ctx.fillStyle = spectral ? '#536779' : '#bed0de';
  ctx.font = '10px Segoe UI';
  ctx.fillText(fmtMetric(ymax), 3, 17);
  ctx.fillText(fmtMetric(ymin), 3, h - 22);
  for (let i = 0; i <= 4; i++) {
    ctx.fillText(fmtMetric(xmin + (xSpan * i) / 4), pad + ((w - pad - 30) * i) / 4, h - 7);
  }
}

/**
 * Initialize the browser interactive SignalProof workbench.
 *
 * @param {{ document?: Document, window?: Window & typeof globalThis, fetchImpl?: typeof fetch }} [env={}]
 */
export function initWorkbench(env = {}) {
  const doc = env.document ?? globalThis.document;
  const win = env.window ?? globalThis.window;
  const fetchImpl = env.fetchImpl ?? globalThis.fetch;
  if (!doc || !win) return;

  /** @param {string} id */
  const $ = (id) => /** @type {any} */ (doc.getElementById(id));

  /**
   * @param {string} tag
   * @param {string} [text]
   * @param {string} [cls]
   */
  const createEl = (tag, text, cls) => {
    const el = doc.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  };

  let rows = demo('hum');
  /** @type {SignalReport | undefined} */
  let report;
  let name = 'Synthetic / 50 Hz interference';
  /** @type {DemoKind | null} */
  let currentKind = 'hum';
  let revision = 0;
  /** @type {{ name: string, report: SignalReport } | null} */
  let reference = null;
  /** @type {Record<string, any> | null} */
  let explanation = null;

  /** @param {string} message */
  const showError = (message) => {
    const msgEl = $('message');
    msgEl.textContent = message;
    msgEl.hidden = false;
  };

  const clearAI = () => {
    revision++;
    explanation = null;
    $('ai-result').replaceChildren();
    $('ai-status').textContent = 'Not requested. Measurements work without AI.';
  };

  /**
   * @param {string} filename
   * @param {string} text
   * @param {string} mimeType
   */
  const saveDownload = (filename, text, mimeType) => {
    const url = URL.createObjectURL(new Blob([text], { type: mimeType }));
    const anchor = /** @type {HTMLAnchorElement} */ (createEl('a'));
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  /** @param {string} id */
  const createEvidenceAnchor = (id) => {
    const link = /** @type {HTMLAnchorElement} */ (createEl('a', id, 'evidence-link'));
    link.href = `#${id}`;
    link.addEventListener('click', () => {
      const target = $(id);
      if (target) target.open = true;
    });
    return link;
  };

  /** @param {Record<string, any>} exp */
  const renderExplanation = (exp) => {
    explanation = exp;
    const container = $('ai-result');
    container.replaceChildren(createEl('p', exp.summary));
    const refs = createEl('p');
    for (const id of exp.evidenceIds) {
      refs.append(createEvidenceAnchor(id));
    }
    container.append(refs);
    const telemetry = formatTelemetryLine(exp.usage, exp.duration_s);
    if (telemetry) {
      container.append(createEl('p', telemetry, 'uncertainty'));
    }
    container.append(createEl('p', exp.uncertainty, 'uncertainty'), createEl('p', exp.notice, 'uncertainty'));
  };

  const drawPlots = () => {
    if (!report) return;
    const dpr = win.devicePixelRatio || 1;
    plotCanvas($('trace'), selectTraceWindow(rows, report.duration), report, {}, dpr);
    plotCanvas($('spectrum'), selectSpectrumPoints(report), report, { spectral: true, empty: !report.spectrum.length }, dpr);
  };

  const renderComparison = () => {
    const container = $('comparison-result');
    container.replaceChildren();
    if (!reference || !report) {
      $('comparison-status').textContent = 'Pin a capture, then load another capture to compare the measurements.';
      return;
    }
    $('comparison-status').textContent = `Reference: ${reference.name}. Current: ${name}.`;
    try {
      const result = compareReports(reference.report, report);
      const table = createEl('table');
      const headRow = createEl('tr');
      for (const title of ['Measurement', 'Reference', 'Current', 'Change']) {
        headRow.append(createEl('th', title));
      }
      const thead = createEl('thead');
      thead.append(headRow);
      table.append(thead);

      const tbody = createEl('tbody');
      for (const item of result.evidence.filter((e) => ['E2', 'E3', 'E4'].includes(e.id))) {
        const tr = createEl('tr');
        for (const colText of formatComparisonRow(item)) {
          tr.append(createEl('td', colText));
        }
        tbody.append(tr);
      }
      table.append(tbody);
      container.append(
        table,
        createEl('p', `Flags cleared: ${result.cleared.join(', ') || 'none'}. Flags added: ${result.added.join(', ') || 'none'}.`),
        createEl('p', result.notice, 'muted'),
      );
    } catch (err) {
      container.append(createEl('p', err instanceof Error ? err.message : String(err)));
    }
  };

  /** @param {SignalReport} activeReport */
  const renderAnalysisDom = (activeReport) => {
    $('source-label').textContent = name;
    $('capture-meta').textContent = `${activeReport.samples.toLocaleString()} samples / ${fmtMetric(activeReport.fs)} Hz`;

    const metricSpecs = [
      ['AC RMS', 'E2'],
      ['Near ADC rails', 'E3'],
      ['48–52 Hz share', 'E4'],
    ];
    $('metrics').replaceChildren(
      ...metricSpecs.map(([title, id]) => {
        const item = activeReport.evidence.find((e) => e.id === id);
        const card = createEl('div', undefined, 'metric');
        card.append(createEl('span', title));
        const valEl = createEl('strong', fmtMetric(item?.value ?? null));
        valEl.append(createEl('small', !item || item.value === null ? '' : ` ${item.unit}`));
        card.append(valEl);
        return card;
      }),
    );

    $('fft-note').textContent = activeReport.spectrum.length
      ? `First ${activeReport.spectralWindow.samples} / ${activeReport.samples} samples · ${fmtMetric(activeReport.spectralWindow.binSpacingHz)} Hz bin spacing`
      : 'Withheld: capture conditions not met';

    $('finding-count').textContent = `${activeReport.findings.length} finding${activeReport.findings.length > 1 ? 's' : ''}`;
    $('findings').replaceChildren(
      ...activeReport.findings.map((f) => {
        const article = createEl('article', undefined, `finding ${f.severity}`);
        const body = createEl('div');
        article.append(createEl('span'), body);
        body.append(createEl('h3', f.title), createEl('p', f.next));
        for (const id of f.evidence) {
          body.append(createEvidenceAnchor(id));
        }
        return article;
      }),
    );

    $('evidence').replaceChildren(
      ...activeReport.evidence.map((e) => {
        const details = createEl('details');
        details.id = e.id;
        const summary = createEl('summary');
        summary.append(
          createEl('span', e.id, 'ref'),
          createEl('span', e.label),
          createEl('strong', `${fmtMetric(e.value)}${e.value === null ? '' : ` ${e.unit}`}`),
        );
        details.append(summary, createEl('p', e.method));
        return details;
      }),
    );
  };

  const runAnalysis = () => {
    try {
      const minRaw = $('railMin').value;
      const maxRaw = $('railMax').value;
      if (!minRaw.trim() || !maxRaw.trim()) {
        throw new Error('Enter both ADC rails.');
      }
      report = analyze(rows, { railMin: Number(minRaw), railMax: Number(maxRaw) });
      $('message').hidden = true;
      clearAI();
      renderAnalysisDom(report);
      drawPlots();
      renderComparison();
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  };

  const demoButtons = doc.querySelectorAll('[data-demo]');
  demoButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = /** @type {DemoKind} */ (/** @type {HTMLElement} */ (btn).dataset.demo);
      currentKind = kind;
      rows = demo(kind);
      name = `Synthetic / ${btn.firstChild?.textContent || kind}`;
      $('railMin').value = '0';
      $('railMax').value = '3.3';
      $('file').value = '';
      demoButtons.forEach((other) => other.setAttribute('aria-pressed', String(other === btn)));
      runAnalysis();
    });
  });

  $('file').addEventListener('change', async () => {
    const file = $('file').files?.[0];
    if (!file) return;
    try {
      if (file.size > 2_000_000) throw new Error('CSV exceeds 2 MB.');
      const parsed = parseCSV(await file.text());
      analyze(parsed, { railMin: Number($('railMin').value), railMax: Number($('railMax').value) });
      currentKind = null;
      rows = parsed;
      name = `Your capture / ${file.name}`;
      demoButtons.forEach((btn) => btn.setAttribute('aria-pressed', 'false'));
      runAnalysis();
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  });

  $('analyze').addEventListener('click', runAnalysis);
  for (const id of ['railMin', 'railMax']) {
    $(id).addEventListener('input', () => {
      clearAI();
      $('ai-status').textContent = 'ADC range changed. Recalculate before requesting an explanation.';
    });
  }

  $('downloadCSV').addEventListener('click', () => saveDownload('signalproof-capture.csv', toCSV(rows), 'text/csv'));
  $('pin-reference').addEventListener('click', () => {
    if (report) {
      reference = { name, report };
      renderComparison();
    }
  });
  $('clear-reference').addEventListener('click', () => {
    reference = null;
    renderComparison();
  });

  $('export').addEventListener('click', () => {
    if (!report) return;
    /** @type {unknown} */
    let comparison = null;
    if (reference) {
      try {
        comparison = compareReports(reference.report, report);
      } catch (err) {
        comparison = { unavailable: err instanceof Error ? err.message : String(err) };
      }
    }
    const payload = {
      ...report,
      exportedAt: new Date().toISOString(),
      source: { name, synthetic: currentKind !== null },
      explanation,
      explanationStatus: $('ai-status').textContent,
      reference: reference ? { name: reference.name, evidence: reference.report.evidence, findings: reference.report.findings } : null,
      comparison,
    };
    saveDownload('signalproof-report.json', JSON.stringify(payload, null, 2), 'application/json');
  });

  $('mode').value = win.location.hostname.endsWith('github.io') ? 'recorded' : 'live';
  const updateMode = () => {
    clearAI();
    const isRecorded = $('mode').value === 'recorded';
    $('access-label').hidden = isRecorded;
    $('explain').textContent = isRecorded ? 'View recorded Meta response' : 'Explain with Meta Muse Spark Open';
  };
  for (const id of ['language', 'mode']) {
    $(id).addEventListener('change', updateMode);
  }
  updateMode();

  $('explain').addEventListener('click', async () => {
    if (
      !report ||
      !$('railMin').value.trim() ||
      !$('railMax').value.trim() ||
      Number($('railMin').value) !== report.railMin ||
      Number($('railMax').value) !== report.railMax
    ) {
      showError('Recalculate after changing ADC rails.');
      return;
    }

    const currentRev = revision;
    const kind = currentKind;
    const activeReport = report;
    const button = $('explain');
    button.disabled = true;
    explanation = null;
    $('ai-result').replaceChildren();

    try {
      const lang = $('language').value;
      const token = $('access').value;
      /** @type {Record<string, string>} */
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;

      if ($('mode').value === 'recorded') {
        if (!kind || activeReport.railMin !== 0 || activeReport.railMax !== 3.3) {
          throw new Error('Recorded responses cover built-in examples at 0–3.3 V only. Select live mode for custom captures.');
        }
        $('ai-status').textContent = 'Loading the saved model response. No inference request is sent.';
        const response = await fetchImpl('./docs/verified_live_responses.json', { cache: 'no-store' });
        if (!response.ok) throw new Error('Recorded response file is unavailable.');
        const rec = (await response.json())[`${kind}:${lang}`];
        if (!rec) throw new Error('No recorded response for this example and language.');
        if (currentRev !== revision) return;
        $('ai-status').textContent = `Recorded live response · ${rec.recordedAt} · ${rec.provider} / ${rec.model}. No new inference.`;
        renderExplanation(rec);
        return;
      }

      $('ai-status').textContent = 'Sending samples to this server for recomputation. Only derived measurements go to Meta Muse Spark Open.';
      const response = await fetchImpl('/api/analyze', {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({
          rows,
          options: { railMin: activeReport.railMin, railMax: activeReport.railMax },
          explain: true,
          language: lang,
        }),
      });

      if (!response.ok) {
        let message;
        if (response.status === 403) {
          message = 'Enter the owner access token for this hosted server.';
        } else if (response.status === 429) {
          const rawRetry = response.headers?.get?.('Retry-After')?.trim() ?? '';
          const seconds = /^\d+$/.test(rawRetry) ? Number(rawRetry) : NaN;
          message =
            Number.isSafeInteger(seconds) && seconds > 0
              ? `Too many requests. Try again in ${seconds} second${seconds === 1 ? '' : 's'}. Measurements remain available.`
              : 'Too many requests. Try again later. Measurements remain available.';
        } else {
          message =
            'Live AI needs the SignalProof server. Run npm start and open localhost:8789, or select recorded mode for built-in examples.';
        }
        throw new Error(message);
      }

      const result = await response.json();
      if (currentRev !== revision) return;
      const exp = result.explanation;
      $('ai-status').textContent = exp.status === 'live' ? `Live response / ${exp.provider || 'Meta'} · ${exp.model}` : exp.message || exp.status;
      if (exp.status === 'live') renderExplanation(exp);
    } catch (err) {
      if (currentRev === revision) {
        const isTimeout = err instanceof Error && err.name === 'TimeoutError';
        $('ai-status').textContent = isTimeout
          ? 'AI request timed out. Measurements remain available.'
          : err instanceof Error
            ? err.message
            : String(err);
      }
    } finally {
      button.disabled = false;
    }
  });

  win.addEventListener('resize', drawPlots);
  runAnalysis();
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  initWorkbench();
}
