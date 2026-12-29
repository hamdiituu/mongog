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

it('keeps pin boundaries local and moves across them without changing other tabs', () => {
  const a = state().openWelcome();
  const b = state().openQuery();
  const c = state().openSql();
  state().setTabPinned(a, true);
  state().moveTab(b, { group: 0, index: 0 });
  expect(state().tabs[0]).toMatchObject({ id: b, pinned: true });
  state().moveTab(b, { group: 0, index: 3 });
  expect(state().tabs[2]).toMatchObject({ id: b, pinned: false });
  state().moveTab(c, { group: 0, edge: 'left' });
  state().setTabPinned(b, true);
  expect(state().groups.map(g => g.ids)).toEqual([[c], [a, b]]);
});

it('rejects queued execution events after a disconnect until a new run starts', () => {
  const tab = state().openQuery({ connectionId: 'local' });
  state().prepareExecution(tab, 'local', 'old');
  state().failExecutionsForConnection('local', 'Offline');
  const finished = { type: 'execution-finished', status: 'completed', durationMs: 3 } as const;
  state().applyEngineEvent(tab, 'local', 'exec', 'old', finished);
  expect(state().results[tab]?.status).toBe('error');
  state().prepareExecution(tab, 'local', 'new');
  state().applyEngineEvent(tab, 'local', 'exec2', 'new', finished);
  expect(state().results[tab]?.status).toBe('completed');
});

it('opens a tab beside the active one, after the pinned tabs, and closes back to the last used tab', () => {
  const a = state().openWelcome();
  const b = state().openQuery();
  const c = state().openQuery();
  state().setActiveTab(a);
  const d = state().openSql();
  expect(state().tabs.map(t => t.id)).toEqual([a, d, b, c]);
  state().setTabPinned(c, true);
  state().setTabPinned(b, true);
  state().setActiveTab(c);
  const e = state().openQuery();
  expect(state().tabs.map(t => t.id)).toEqual([c, b, e, a, d]);
  state().setActiveTab(d);
  state().setActiveTab(c);
  state().closeTab(c);
  expect(state().activeTabId).toBe(d);
  state().moveTab(d, { group: 0, edge: 'right' });
  expect(state().groups.map(g => g.active)).toEqual([e, d]);
  const f = state().openQuery();
  expect(state().groups.map(g => g.ids)).toEqual([[b, e, a], [d, f]]);
});
