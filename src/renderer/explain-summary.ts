type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Finds the first part of an explain reply that holds execution statistics. */
function statistics(value: unknown, depth = 0): Fields | null {
  if (depth > 6 || typeof value !== 'object' || value === null) return null;
  if (isFields(value) && isFields(value.executionStats)) return value.executionStats;
  for (const nested of Object.values(value)) {
    const found = statistics(nested, depth + 1);
    if (found) return found;
  }
  return null;
}

function scans(stage: unknown, found = new Set<string>(), depth = 0): Set<string> {
  if (depth > 40 || typeof stage !== 'object' || stage === null) return found;
  if (isFields(stage)) {
    if (stage.stage === 'COLLSCAN') found.add('full collection scan');
    if (stage.stage === 'IXSCAN' && stage.indexName) found.add(`index ${String(stage.indexName)}`);
  }
  for (const nested of Object.values(stage)) scans(nested, found, depth + 1);
  return found;
}

/** One line on what a query cost, or null when the value is no executed plan. */
export function explainSummary(value: unknown): string | null {
  if (!isFields(value) || !('explainVersion' in value || 'queryPlanner' in value || 'stages' in value)) return null;
  const stats = statistics(value);
  if (!stats || stats.nReturned === undefined) return null;
  return [
    [...scans(stats.executionStages)].join(', '),
    `${String(stats.nReturned)} returned`,
    `${String(stats.totalDocsExamined)} documents examined`,
    `${String(stats.totalKeysExamined)} index keys examined`,
    `${String(stats.executionTimeMillis)} ms`,
  ].filter(Boolean).join(' · ');
}
