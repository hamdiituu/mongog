import type { WorkspaceTab, EditorGroup } from '../shared/domain/workspace.js';
import { tabForPersistence } from '../shared/ipc/desktop-api.js';
import { workspaceSaveSchema } from '../shared/ipc/index.js';

export interface PersistedWorkspaceInput {
  tabs: WorkspaceTab[];
  groups?: EditorGroup[];
  activeTabId: string | null;
  sidebarWidth: number;
}

/**
 * Exactly what main stores: the save schema strips renderer-only tab fields
 * (column order, page size, criteria visibility…). When only those change,
 * a save would serialize every editor buffer and write SQLite for nothing.
 * Null means main would reject the state, so the caller still saves.
 */
export function persistedWorkspaceFingerprint(state: PersistedWorkspaceInput): string | null {
  const parsed = workspaceSaveSchema.safeParse({ state: { ...state, tabs: state.tabs.map(tabForPersistence) } });
  return parsed.success ? JSON.stringify(parsed.data) : null;
}
