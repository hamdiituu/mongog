import { beforeEach, expect, it, vi } from 'vitest';
import { useWorkspaceStore } from '../../../src/renderer/stores/workspace.js';
import { savedInputForTab } from '../../../src/renderer/saved-item-utils.js';
import { persistedWorkspaceFingerprint } from '../../../src/renderer/workspace-persistence.js';
import { savedCreateItemSchema, savedUpdateItemSchema, workspaceSaveSchema } from '../../../src/shared/ipc/index.js';
import { createDesktopApi, tabForPersistence } from '../../../src/shared/ipc/desktop-api.js';
import { resetWorkspaceStores } from './helpers/workspace.js';

beforeEach(resetWorkspaceStores);
const workspace = useWorkspaceStore.getState;

it('keeps a draft and a saved note separate across focus, pin, split and restore', () => {
  const draft = workspace().openNote();
  workspace().updateTab(draft, { editorContent: 'plain\ntext', dirty: true });
  workspace().setTabPinned(draft, true);
  const input = savedInputForTab(workspace().tabs[0]!, 'note');
  expect(input).toMatchObject({ type: 'note', connectionId: null, payload: { type: 'note', text: 'plain\ntext' } });
  expect(savedCreateItemSchema.parse(input)).toEqual(input);
  expect(savedUpdateItemSchema.safeParse({ ...input, id: 'saved' }).success).toBe(true);
  expect(savedCreateItemSchema.safeParse({ ...input, type: 'query' }).success).toBe(false);
  const item = { ...input, name: 'Memo', id: 'saved', createdAt: 1, updatedAt: 1 };
  const id = workspace().openSavedItem(item);
  workspace().setTabPinned(id, true);
  expect(workspace().tabs.find(tab => tab.id === id)?.dirty).toBe(false);
  workspace().moveTab(id, { group: 0, edge: 'right' });
  workspace().setActiveTab(draft);
  expect(workspace().openSavedItem(item)).toBe(id);
  expect(workspace().activeTabId).toBe(id);
  const { state } = workspaceSaveSchema.parse({ state: workspace() });
  resetWorkspaceStores();
  workspace().restore(state);
  expect(workspace().groups).toHaveLength(2);
  expect(workspace().tabs).toMatchObject([
    { id: draft, kind: 'note', pinned: true, dirty: true, editorContent: 'plain\ntext' },
    { id, kind: 'note', savedItemId: 'saved', title: 'Memo', dirty: false, editorContent: 'plain\ntext' },
  ]);
  workspace().detachSavedItems(['saved']);
  expect(workspace().tabs[1]).toMatchObject({ savedItemId: undefined, dirty: true });
});

it('omits credentials in notes from autosave and leaves query tabs as they were', async () => {
  const id = workspace().openNote();
  const text = 'mongodb://user:example@localhost';
  workspace().updateTab(id, { editorContent: text, savedItemId: 'previous' });
  const { tabs, groups, activeTabId, sidebarWidth } = workspace();
  const state = { tabs, groups, activeTabId, sidebarWidth };
  const invoke = vi.fn().mockResolvedValue(undefined);
  await createDesktopApi(invoke, vi.fn()).workspace.save(state);
  expect(JSON.stringify(invoke.mock.calls)).not.toContain(text);
  expect(persistedWorkspaceFingerprint(state)).not.toContain(text);
  expect(tabs[0]?.editorContent).toBe(text);
  const query = { ...tabs[0]!, kind: 'query' as const };
  expect(tabForPersistence(query)).toBe(query);
});
