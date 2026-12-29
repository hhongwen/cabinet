export const reportedNumber = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

export function sumKnown(...values) {
  if (values.some((v) => v === null)) return null;
  const sum = values.reduce((total, v) => total + v, 0);
  return Number.isFinite(sum) ? sum : null;
}

export function mergeUsageStep(previous, step) {
  if (previous === null) return step;
  return Object.fromEntries(Object.keys(step).map((key) => [key, sumKnown(previous[key], step[key])]));
}

export const knownUsage = (usage) => (usage && Object.values(usage).some((v) => v !== null) ? usage : null);

export function storedUsageNumber(value, format) {
  const n = reportedNumber(value);
  return n === 0 && format !== 2 ? null : n;
}
