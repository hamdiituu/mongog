import { memo, useState } from 'react';
import type { WorkspaceTab } from '../../../shared/domain/index.js';
import { useWorkspaceStore } from '../../stores/workspace.js';
import { QueryWorkspace } from '../Editor/QueryWorkspace.js';
import { SqlWorkspace } from '../Sql/SqlWorkspace.js';
import { CollectionBrowser } from './CollectionBrowser.js';
import { s } from './collection-view-styles.js';

/** Every activated collection tab stays mounted; only the tab whose props changed re-renders. */
export const CollectionView = memo(CollectionTabView);

function CollectionTabView({ tab, active }: { tab: WorkspaceTab; active: boolean }) {
  const setCollectionView = useWorkspaceStore((state) => state.setCollectionView);
  const view = tab.collectionViewMode ?? 'documents';
  const namespace = `${tab.database ?? 'admin'}.${tab.collection ?? ''}`;
  // Query/SQL editors mount on first use and are then only hidden, so their
  // text, undo history and results survive view and tab switches.
  const [editorViewsMounted, setEditorViewsMounted] = useState({ query: false, sql: false });
  if (active && view !== 'documents' && !editorViewsMounted[view]) {
    setEditorViewsMounted({ ...editorViewsMounted, [view]: true });
  }

  return (
    <div style={s.workspace}>
      <div style={s.contextBar}>
        <span style={s.contextNamespace} title={namespace}>{namespace}</span>
        {(['documents', 'query', 'sql'] as const).map((candidate) => (
          <button
            key={candidate}
            style={{ ...s.viewButton, ...(view === candidate ? s.viewButtonActive : {}) }}
            aria-pressed={view === candidate}
            onClick={() => setCollectionView(tab.id, candidate)}
          >
            {candidate === 'documents' ? 'Documents' : candidate === 'query' ? 'Query' : 'SQL'}
            {candidate === 'sql' && (
              <span style={{ ...s.betaBadge, marginLeft: 5 }} aria-hidden="true">beta</span>
            )}
          </button>
        ))}
      </div>

      <div style={{ ...s.surface, display: view === 'documents' ? 'flex' : 'none' }}>
        <CollectionBrowser key={tab.id} tab={tab} />
      </div>

      {editorViewsMounted.query && (
        <div style={{ ...s.surface, display: view === 'query' ? 'flex' : 'none', flexDirection: 'column' }}>
          <QueryWorkspace tabId={tab.id} active={active && view === 'query'} contextLocked />
        </div>
      )}

      {editorViewsMounted.sql && (
        <div style={{ ...s.surface, display: view === 'sql' ? 'flex' : 'none', flexDirection: 'column' }}>
          <SqlWorkspace tabId={tab.id} active={active && view === 'sql'} contextLocked />
        </div>
      )}
    </div>
  );
}
