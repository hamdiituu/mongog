import { expect, it } from 'vitest';
import { checkPipeline, sumStats } from '../../../src/query-runtime/admin/maintenance.js';

it('sums sharded storage stats and weights average size by document count', () => {
  expect(sumStats([
    { storageStats: { count: 4, size: 80, storageSize: 400, nindexes: 2, totalIndexSize: 64 } },
    { storageStats: { count: 1, size: 120, storageSize: 240, nindexes: 3, totalIndexSize: 96 } },
  ])).toEqual({ documents: 5, dataSize: 200, avgDocumentSize: 40, storageSize: 640, indexes: 5, totalIndexSize: 160 });
  expect(sumStats([{ storageStats: {} }]).avgDocumentSize).toBe(0);
});

it('rejects write stages including nested pipelines but allows literals', () => {
  for (const value of [{}, [null], [1], [{ $out: 'x' }], [{ $lookup: { pipeline: [{ $merge: 'target' }] } }]]) {
    expect(() => checkPipeline(value)).toThrow(expect.objectContaining({ category: 'Validation' }));
  }
  checkPipeline([{ $project: { value: { $literal: { $out: 'x' } } } }]);
});
