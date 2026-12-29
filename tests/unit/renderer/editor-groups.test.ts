import { beforeEach, expect, it } from 'vitest';
import { useWorkspaceStore } from '../../../src/renderer/stores/workspace.js';
import { restoreGroups } from '../../../src/renderer/stores/editor-groups.js';
import { resetWorkspaceStores } from './helpers/workspace.js';

const state = useWorkspaceStore.getState;
beforeEach(resetWorkspaceStores);

it('moves the original running tab, opens in focus and collapses empty groups', () => {
  const a = state().openWelcome();
  const b = state().openQuery();
  state().updateTab(b, { dirty: true, editorContent: 'unsaved' });
  state().prepareExecution(b, 'local', 'run');
  const execution = state().results[b];
  state().moveTab(b, { group: 0, edge: 'left' });
  expect(state().groups.map(g => g.active)).toEqual([b, a]);
  state().setActiveTab(a);
  const c = state().openSql();
  expect(state().groups.map(g => g.ids)).toEqual([[b], [a, c]]);
  state().moveTab(b, { group: 1, index: 1 });
  expect(state().groups.map(g => g.ids)).toEqual([[a, b, c]]);
  expect(state().results[b]).toBe(execution);
  expect(state().tabs[1]).toMatchObject({ dirty: true, editorContent: 'unsaved' });
  state().moveTab(a, { group: 0, edge: 'right' });
  state().closeTab(a);
  expect(state().groups).toHaveLength(1);
  expect(state().activeTabId).toBe(b);
});

it('round trips a split and falls back for legacy, overlapping and corrupt groups', () => {
  const a = state().openWelcome();
  const b = state().openQuery();
  state().moveTab(b, { group: 0, edge: 'right' });
  const { tabs, activeTabId, groups } = state();
  state().restore({ tabs, activeTabId, groups });
  expect(state().groups).toEqual(groups);
  for (const bad of [undefined, {}, [groups[0], groups[0]], [groups[0], { ...groups[1], weight: -1 }]]) {
    expect(restoreGroups(tabs, b, bad)).toEqual([{ ids: [a, b], active: b, weight: 1 }]);
  }
});
