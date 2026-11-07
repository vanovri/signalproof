// @ts-check
// Deltas describe measurements, never a repaired sensor or a proven cause.
import { isFiniteNumber } from './engine.mjs';

/**
 * @typedef {import('./engine.mjs').SignalReport} SignalReport
 * @typedef {import('./engine.mjs').EvidenceId} EvidenceId
 *
 * @typedef {object} EvidenceDelta
 * @property {EvidenceId} id
 * @property {string} label
 * @property {string} unit
 * @property {number | null} before
 * @property {number | null} after
 * @property {number | null} delta
 *
 * @typedef {object} ComparisonResult
 * @property {EvidenceDelta[]} evidence
 * @property {string[]} cleared
 * @property {string[]} added
 * @property {string} notice
 */

const COMPARISON_NOTICE = 'Changes describe these captures only. They do not prove a repair, a cause, or sensor accuracy.';

/**
 * @param {unknown} candidate
 * @returns {candidate is SignalReport}
 */
function isValidReport(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
  const r = /** @type {Record<string, unknown>} */ (candidate);
  return (
    isFiniteNumber(r.railMin) &&
    isFiniteNumber(r.railMax) &&
    isFiniteNumber(r.fs) &&
    r.fs > 0 &&
    isFiniteNumber(r.samples) &&
    Number.isInteger(r.samples) &&
    r.samples > 0 &&
    Array.isArray(r.evidence) &&
    Array.isArray(r.findings)
  );
}

/**
 * Compare a pinned reference signal report against a current signal report under matching capture parameters.
 *
 * @param {SignalReport} reference
 * @param {SignalReport} current
 * @returns {ComparisonResult}
 */
export function compareReports(reference, current) {
  if (!isValidReport(reference) || !isValidReport(current)) {
    throw new Error('Both reference and current captures must be valid signal reports.');
  }
  if (reference.railMin !== current.railMin || reference.railMax !== current.railMax) {
    throw new Error('Use the same declared ADC rails for both captures.');
  }
  if (Math.abs(reference.fs - current.fs) > 1e-6 * Math.max(reference.fs, current.fs)) {
    throw new Error('Use matching sample rates for this comparison.');
  }
  if (reference.samples !== current.samples) {
    throw new Error('Use the same sample count for both captures.');
  }

  const refEvidenceById = new Map(reference.evidence.map((item) => [item.id, item]));
  const evidence = current.evidence.map((e) => {
    const beforeItem = refEvidenceById.get(e.id);
    const beforeVal = beforeItem !== undefined ? beforeItem.value : null;
    const afterVal = e.value;
    return {
      id: e.id,
      label: e.label,
      unit: e.unit,
      before: beforeVal,
      after: afterVal,
      delta: beforeVal === null || afterVal === null ? null : afterVal - beforeVal,
    };
  });

  const currentFindingIds = new Set(current.findings.map((f) => f.id));
  const referenceFindingIds = new Set(reference.findings.map((f) => f.id));

  const cleared = reference.findings
    .filter((f) => f.id !== 'no-flags' && !currentFindingIds.has(f.id))
    .map((f) => f.id);

  const added = current.findings
    .filter((f) => f.id !== 'no-flags' && !referenceFindingIds.has(f.id))
    .map((f) => f.id);

  return {
    evidence,
    cleared,
    added,
    notice: COMPARISON_NOTICE,
  };
}
