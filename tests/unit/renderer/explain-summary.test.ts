import { describe, expect, it } from 'vitest';
import { explainSummary } from '../../../src/renderer/explain-summary.js';

const stats = (stage: object) => ({
  nReturned: 2, totalDocsExamined: 9, totalKeysExamined: 3, executionTimeMillis: 4, executionStages: stage,
});

describe('explainSummary', () => {
  it('names the scan of a find', () => {
    expect(explainSummary({ queryPlanner: {}, executionStats: stats({ stage: 'COLLSCAN' }) }))
      .toBe('full collection scan · 2 returned · 9 documents examined · 3 index keys examined · 4 ms');
  });

  it('finds the statistics of an aggregation and of nested stages', () => {
    const executionStats = stats({ stage: 'FETCH', inputStage: { stage: 'IXSCAN', indexName: 'a_1' } });
    expect(explainSummary({ explainVersion: '1', stages: [{ $cursor: { executionStats } }, { $group: {} }] }))
      .toMatch(/^index a_1 · 2 returned/);
  });

  it('ignores other values and plans that did not run', () => {
    for (const value of [null, 1, [], { executionStats: stats({}) }, { queryPlanner: {} }]) {
      expect(explainSummary(value)).toBeNull();
    }
  });
});
