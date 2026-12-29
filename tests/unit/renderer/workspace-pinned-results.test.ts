import { beforeEach, describe, expect, it } from 'vitest';
import type { QueryResult } from '../../../src/shared/domain/index.js';
import { useWorkspaceStore } from '../../../src/renderer/stores/workspace.js';

const TEXT = 'const a = 1;\ndb.users\n  .find();';
const page: QueryResult = { kind: 'documents', cursorId: 'c', documents: [], pageSize: 50, hasMore: true };
const store = () => useWorkspaceStore.getState();
const run = (id: string) => {
  store().prepareExecution('tab', 'conn', id, TEXT);
  store().applyEngineEvent('tab', 'conn', `exec-${id}`, id, {
    type: 'result', index: 1, durationMs: 1, result: page,
    range: { startLine: 2, startCol: 1, endLine: 3, endCol: 11 },
  });
};
const execution = () => store().results.tab!;

describe('pinned results', () => {
  beforeEach(() => useWorkspaceStore.setState({ results: {} }));

  it('keeps a pinned result with its statement when the script runs again', () => {
    run('1');
    store().togglePinnedResult('tab', 1, 'shop');
    run('2');
    expect(execution().statementResults).toHaveLength(1);
    expect(execution().statementResults[0]!.pinned).toBeUndefined();
    expect(execution().pinnedResults).toMatchObject([
      { cursorClosed: true, pinned: { database: 'shop', source: 'db.users\n  .find();' } },
    ]);
    run('3');
    expect(execution().pinnedResults).toHaveLength(1);
    store().removePinnedResult('tab', execution().pinnedResults[0]!.pinned!.id);
    expect(execution().pinnedResults).toEqual([]);
  });

  it('drops an unpinned result and limits how many are kept', () => {
    run('1');
    store().togglePinnedResult('tab', 1, 'shop');
    store().togglePinnedResult('tab', 1, 'shop');
    run('2');
    expect(execution().pinnedResults).toEqual([]);
    for (let index = 0; index < 12; index++) {
      store().togglePinnedResult('tab', 1, 'shop');
      run(`n${index}`);
    }
    expect(execution().pinnedResults).toHaveLength(10);
  });
});
