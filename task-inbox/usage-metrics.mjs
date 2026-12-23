// Normalize provider usage without silently replacing absent metrics with zeros.
export const reportedNumber = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;

// A turn total is known only when every contributing step reports that field.
export function sumKnown(...values) {
  if (values.some(v => v === null)) return null;
  const sum = values.reduce((total, v) => total + v, 0);
  return Number.isFinite(sum) ? sum : null;
}

export function mergeUsageStep(previous, step) {
  if (previous === null) return step;
  return Object.fromEntries(Object.keys(step).map(key => [key, sumKnown(previous[key], step[key])]));
}

export const knownUsage = usage => usage && Object.values(usage).some(v => v !== null) ? usage : null;

// Historical adapters filled missing fields with zeros. Preserve positive
// observations, but do not reinterpret those ambiguous legacy zeros as free
// or as measured token counts. New normalized rows carry usage_format=2.
export function storedUsageNumber(value, format) {
  const n = reportedNumber(value);
  return n === 0 && format !== 2 ? null : n;
}
