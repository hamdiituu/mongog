import { lazy, memo, Suspense, useEffect, useRef, useCallback, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Explorer } from './components/Sidebar/Explorer.js';
import { EditorGrid } from './components/TabBar/EditorGrid.js';
import { QueryWorkspace } from './components/Editor/QueryWorkspace.js';
import { SqlWorkspace } from './components/Sql/SqlWorkspace.js';
import { AdminView } from './components/Admin/AdminView.js';
import { ChangeStreamView } from './components/Admin/ChangeStreamView.js';
import { WelcomeView } from './components/Welcome/WelcomeView.js';
import { ConnectionsView } from './components/Connections/ConnectionsView.js';
import { SettingsView } from './components/Settings/SettingsView.js';
import { ReleaseNotesView } from './components/ReleaseNotes/ReleaseNotesView.js';
import { UpdatesView } from './components/Updates/UpdatesView.js';
import { ActivityLogView } from './components/Activity/ActivityLogView.js';
import { ErrorBoundary } from './components/Common/ErrorBoundary.js';
import { CommandPalette } from './components/CommandPalette/CommandPalette.js';
import type { WorkspaceTab } from '../shared/domain/index.js';
import { NoteView } from './components/Saved/NoteView.js';
import { useWorkspaceStore } from './stores/workspace.js';
import { useConnectionStore } from './stores/connections.js';
import { useSchemaCache } from './stores/schema-cache.js';
import { getMonacoTheme, theme } from './theme.js';
import { useSettingsStore } from './stores/settings.js';
import { useSavedLibraryStore } from './stores/saved.js';
import { bootMonaco } from './monaco/boot.js';
import { ExportProgressOverlay } from './components/Export/ExportProgressOverlay.js';
import { useExportJobsStore } from './stores/exports.js';
import { DataTransferProgressOverlay } from './components/DataTransfer/DataTransferProgressOverlay.js';
import { useDataTransferStore } from './stores/data-transfer.js';
import { useUpdatesStore } from './stores/updates.js';
import { DatabaseRenameProgressOverlay } from './components/Database/DatabaseRenameProgressOverlay.js';
import { useDatabaseRenameJobsStore } from './stores/database-renames.js';
import { MONGOG_RELEASES_URL, type MongoGDesktopApi } from '../shared/ipc/index.js';
import { createFrameBatcher } from './engine-event-batcher.js';
import { persistedWorkspaceFingerprint } from './workspace-persistence.js';
import { confirmAction } from './confirm-action.js';

// The collection and data-transfer workspaces pull in the TypeScript compiler
// (criteria parsing), so they load as chunks instead of delaying the first paint.
const loadCollectionView = () => import('./components/Results/CollectionView.js');
const DataTransferView = lazy(() => import('./components/DataTransfer/DataTransferView.js')
  .then((module) => ({ default: module.DataTransferView })));
const CollectionView = lazy(() => loadCollectionView().then((module) => ({ default: module.CollectionView })));

type EngineEventPayload = Parameters<Parameters<MongoGDesktopApi['events']['onEngineEvent']>[0]>[0];

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let savedWorkspaceFingerprint: string | null = null;

export default function App() {
  // Select only what App renders: engine events update `results` many times per run.
  const { activeTabId, tabs, groups, sidebarWidth, restore } = useWorkspaceStore(useShallow((state) => ({
    activeTabId: state.activeTabId,
    tabs: state.tabs,
    sidebarWidth: state.sidebarWidth, groups: state.groups,
    restore: state.restore,
  })));
  const load = useConnectionStore((state) => state.load);
  const loadSettings = useSettingsStore((state) => state.load);
  const engineSubRef = useRef<(() => void) | null>(null);
  const initializedRef = useRef(false);
  const [startupReady, setStartupReady] = useState(false);
  const workspaceReadyRef = useRef(false);
  const workspaceMetadataRef = useRef('');

  // Save workspace state (debounced).
  const persist = useCallback((delayMs = 500) => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    const save = () => {
      const { tabs: t, activeTabId: a, groups, sidebarWidth: width } = useWorkspaceStore.getState();
      const state = { tabs: t, activeTabId: a, groups, sidebarWidth: width };
      // Skip saves where only renderer-only fields changed (column order, page size…).
      const fingerprint = persistedWorkspaceFingerprint(state);
      if (fingerprint !== null && fingerprint === savedWorkspaceFingerprint) return;
      void window.mongog.workspace.save(state)
        .then(() => { savedWorkspaceFingerprint = fingerprint; })
        .catch(() => undefined);
    };
    if (delayMs === 0) {
      save();
      return;
    }
    saveTimer = setTimeout(() => {
      saveTimer = null;
      save();
    }, delayMs);
  }, []);

  // Load workspace state on startup.
  useEffect(() => {
    // React StrictMode intentionally re-runs effects in development. A second
    // restore can otherwise race with the user's first interaction and bring
    // Welcome back to the foreground after they have opened Connections.
    if (initializedRef.current) return;
    initializedRef.current = true;
    void load();
    void useUpdatesStore.getState().check();
    void Promise.all([
      loadSettings(),
      window.mongog.workspace.load().catch(() => null),
    ]).then(([, saved]) => {
      if (saved && saved.tabs.length > 0) {
        restore(saved);
      }
    }).catch(() => undefined).finally(() => {
      void useSavedLibraryStore.getState().load();
      if (useWorkspaceStore.getState().groups.length < 2) useWorkspaceStore.getState().openWelcome();
      const current = useWorkspaceStore.getState();
      workspaceMetadataRef.current = workspaceMetadataFingerprint(current.tabs, current.activeTabId, current.groups);
      workspaceReadyRef.current = true;
      setStartupReady(true);
      persist(0);
    });
  }, [load, loadSettings, persist, restore]);

  // Subscribe to engine events.
  useEffect(() => {
    // Apply in order, but once per frame: React then renders a burst of
    // console/result events in one commit instead of one commit per event.
    const batcher = createFrameBatcher<EngineEventPayload>((payloads) => {
      for (const payload of payloads) {
        if (useConnectionStore.getState().disconnected[payload.connectionId]) continue;
        const store = useWorkspaceStore.getState();
        const routedTabId = payload.tabId && store.results[payload.tabId]
          ? payload.tabId
          : Object.entries(store.results)
            .find(([, result]) => result.executionId === payload.executionId)?.[0];

        if (!routedTabId) continue;
        store.applyEngineEvent(
          routedTabId,
          payload.connectionId,
          payload.executionId,
          payload.runId,
          payload.event,
        );
      }
    });
    engineSubRef.current = window.mongog.events.onEngineEvent((payload) => batcher.push(payload));

    return () => {
      engineSubRef.current?.();
      batcher.dispose();
    };
  }, []);

  useEffect(() => {
    return window.mongog.events.onConnectionState((state) => {
      if (useConnectionStore.getState().disconnected[state.connectionId]) return;
      useConnectionStore.getState().applyRuntimeState(state);
      if (state.status === 'restarting') {
        const message = 'Connection runtime restarted to cancel another query.';
        useSchemaCache.getState().invalidateConnection(state.connectionId);
        useWorkspaceStore.getState().handleRuntimeRestart(
          state.connectionId,
          state.executionId,
          message,
        );
        useExportJobsStore.getState().failConnection(state.connectionId, message);
        useDataTransferStore.getState().failConnection(state.connectionId, message);
        useDatabaseRenameJobsStore.getState().failConnection(state.connectionId, message);
        return;
      }
      if (
        state.status === 'disconnected' ||
        state.status === 'runtime-crashed' ||
        state.status === 'error'
      ) {
        useSchemaCache.getState().invalidateConnection(state.connectionId);
        const message = state.status === 'error'
          ? state.error.message
          : state.status === 'runtime-crashed'
            ? 'Query runtime stopped unexpectedly or was force-killed.'
            : state.reason === 'idle'
              ? `Connection closed after ${formatIdleDuration(state.idleTimeoutMS)} of inactivity. Reconnect to continue.`
              : 'Connection closed while the query was running.';
        useWorkspaceStore.getState().failExecutionsForConnection(state.connectionId, message);
        useExportJobsStore.getState().failConnection(state.connectionId, message);
        useDataTransferStore.getState().failConnection(state.connectionId, message);
        useDatabaseRenameJobsStore.getState().failConnection(state.connectionId, message);
      }
    });
  }, []);

  useEffect(() => window.mongog.events.onUpdateStatus((payload) => {
    useUpdatesStore.getState().applyPayload(payload);
  }), []);

  // Startup consent: when an update becomes available for the first time, ask the
  // user whether to install it now. Declining just silences the prompt and leaves
  // the sidebar badge + Updates tab available for later (phase stays 'available').
  const consentPromptedRef = useRef(false);
  const maybePrompt = async () => {
    const state = useUpdatesStore.getState();
    if (state.phase === 'available' && state.availableVersion && !consentPromptedRef.current) {
      consentPromptedRef.current = true;
      if (state.delivery === 'website') {
        if (await confirmAction(`A new MongoG version (v${state.availableVersion}) is available. Open the MongoG releases page to download it?`)) {
          window.open(MONGOG_RELEASES_URL, '_blank', 'noopener,noreferrer');
        }
      } else if (await confirmAction(`A new MongoG version (v${state.availableVersion}) is available. Download it now? You can choose when to restart.`)) {
        void useUpdatesStore.getState().install();
      }
    }
  };
  useEffect(() => {
    void maybePrompt();
    const unsub = useUpdatesStore.subscribe(() => { void maybePrompt(); });
    return () => {
      unsub();
    };
  }, []);

  useEffect(() => window.mongog.events.onExportProgress((event) => {
    useExportJobsStore.getState().apply(event);
  }), []);

  useEffect(() => window.mongog.events.onDataJobProgress((event) => {
    useDataTransferStore.getState().applyProgress(event);
  }), []);

  useEffect(() => window.mongog.events.onDatabaseRenameProgress((event) => {
    useDatabaseRenameJobsStore.getState().apply(event);
    void useConnectionStore.getState().applyDatabaseRenameProgress(event);
  }), []);

  useEffect(() => {
    const applyEditorTheme = () => {
      void bootMonaco().then((monaco) => monaco.editor.setTheme(getMonacoTheme()));
    };
    window.addEventListener('mongog-theme-change', applyEditorTheme);
    return () => window.removeEventListener('mongog-theme-change', applyEditorTheme);
  }, []);

  // Warm the lazy chunks up once the shell is idle so the first editor or
  // collection opens instantly.
  useEffect(() => {
    if (!startupReady) return;
    const handle = requestIdleCallback(() => {
      void loadCollectionView().catch(() => undefined);
      void bootMonaco().catch(() => undefined);
    });
    return () => cancelIdleCallback(handle);
  }, [startupReady]);

  // Persist workspace state on tab changes.
  useEffect(() => {
    if (!workspaceReadyRef.current) return;
    const metadata = workspaceMetadataFingerprint(tabs, activeTabId, groups);
    const metadataChanged = metadata !== workspaceMetadataRef.current;
    workspaceMetadataRef.current = metadata;
    persist(metadataChanged ? 0 : 500);
  }, [tabs, activeTabId, groups, sidebarWidth, persist]);

  // Save on window close.
  useEffect(() => {
    const onUnload = () => {
      const { tabs: t, activeTabId: a, groups, sidebarWidth: width } = useWorkspaceStore.getState();
      void window.mongog.workspace.save({ tabs: t, activeTabId: a, groups, sidebarWidth: width });
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);

  if (!startupReady) {
    return <div role="status" style={{ padding: 24, color: theme.colors.textMuted }}>Loading workspace…</div>;
  }

  return (
    <div style={{
      display: 'flex', width: '100%', height: '100%', minWidth: 0, minHeight: 0,
      overflow: 'hidden', background: theme.colors.app, color: theme.colors.text,
      fontFamily: 'system-ui',
    }}>
      <ErrorBoundary area="sidebar"><Explorer /></ErrorBoundary>
      <CommandPalette />
      <ExportProgressOverlay />
      <DataTransferProgressOverlay />
      <DatabaseRenameProgressOverlay />
      <div style={{
        flex: 1, minWidth: 0, minHeight: 0, display: 'flex',
        flexDirection: 'column', overflow: 'hidden',
      }}>
        <EditorGrid><WorkspaceContent activeTabId={activeTabId} tabs={tabs} /></EditorGrid>
      </div>
    </div>
  );
}

function formatIdleDuration(idleTimeoutMS?: number): string {
  if (!idleTimeoutMS) return 'the configured idle period';
  const minutes = Math.round(idleTimeoutMS / 60_000);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = minutes / 60;
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}

/**
 * Every tab owns one surface that is mounted the first time the tab is shown
 * and then only hidden, so editors, filters, results and form drafts survive
 * tab switches. Restored tabs stay unmounted until they are first activated;
 * change streams mount immediately because they keep polling in the background.
 */
function WorkspaceContent({
  activeTabId,
  tabs,
}: {
  activeTabId: string | null;
  tabs: WorkspaceTab[];
}) {
  const groups = useWorkspaceStore(state => state.groups);
  const [activatedTabIds, setActivatedTabIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setActivatedTabIds((current) => {
      const next = new Set(tabs.filter((tab) => current.has(tab.id)).map((tab) => tab.id));
      for (const group of groups) next.add(group.active);
      return setsEqual(current, next) ? current : next;
    });
  }, [groups, tabs]);

  const mountedTabs = tabs.filter((tab) => (
    tab.kind === 'change-stream' || groups.some(g => g.active === tab.id) || activatedTabIds.has(tab.id)
  ));

  if (!tabs.some((tab) => tab.id === activeTabId)) {
    return (
      <>
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--color-text-faint)' }}>
          Select or create a tab to begin
        </div>
        {mountedTabs.map((tab) => <TabSurface key={tab.id} tab={tab} active={false} column={-1} />)}
      </>
    );
  }

  return (
    <>
      {mountedTabs.map((tab) => (
        <TabSurface key={tab.id} tab={tab} active={tab.id === activeTabId} column={groups.findIndex(g => g.active === tab.id)} />
      ))}
    </>
  );
}

/** Memoized: editing one tab replaces only that tab object, so the rest skip rendering. */
const TabSurface = memo(function TabSurface({ tab, active, column }: { tab: WorkspaceTab; active: boolean; column: number }) {
  return (
    <div
      data-tab-surface={tab.id}
      {...(tab.kind === 'collection' ? { 'data-collection-surface': tab.id } : {})}
      {...(tab.kind === 'change-stream' ? { 'data-change-stream-surface': tab.id } : {})}
      data-group-surface={column >= 0 ? column : undefined}
      onPointerDownCapture={() => { if (!active) useWorkspaceStore.getState().setActiveTab(tab.id); }}
      onFocusCapture={() => { if (!active) useWorkspaceStore.getState().setActiveTab(tab.id); }}
      aria-hidden={column < 0}
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        gridColumn: 2 * column + 1, gridRow: 2,
        display: column >= 0 ? 'flex' : 'none',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      <ErrorBoundary area="tab" onClose={() => useWorkspaceStore.getState().closeTab(tab.id)}>
        <Suspense fallback={null}>
          <TabContent tab={tab} active={active} />
        </Suspense>
      </ErrorBoundary>
    </div>
  );
});

function setsEqual(left: Set<string>, right: Set<string>): boolean {
  return left.size === right.size && Array.from(left).every((value) => right.has(value));
}

function workspaceMetadataFingerprint(
  tabs: WorkspaceTab[], activeTabId: string | null, groups: { ids: string[]; active: string }[],
): string {
  return JSON.stringify({
    activeTabId,
    // Width-only divider motion uses the same debounce as sidebar resizing.
    groups: groups.map(({ ids, active }) => ({ ids, active })),
    tabs: tabs.map(({
      editorContent: _editorContent,
      sqlEditorContent: _sqlEditorContent,
      documentsState: _documentsState,
      documentsPageSizeOverride: _documentsPageSizeOverride,
      documentsColumnOrder: _documentsColumnOrder,
      documentsColumnOrderManual: _documentsColumnOrderManual,
      documentsCriteriaOpen: _documentsCriteriaOpen,
      dirty: _dirty,
      ...metadata
    }) => metadata),
  });
}

function TabContent({ tab, active }: { tab: WorkspaceTab; active: boolean }) {
  switch (tab.kind) {
    case 'welcome':
      return <WelcomeView />;
    case 'note':
      return <NoteView tab={tab} />;
    case 'query':
      return <QueryWorkspace tabId={tab.id} active={active} />;
    case 'sql':
      return <SqlWorkspace tabId={tab.id} active={active} />;
    case 'collection':
      return <CollectionView tab={tab} active={active} />;
    case 'admin':
      return <AdminView tab={tab} />;
    case 'change-stream':
      return <ChangeStreamView tab={tab} />;
    case 'connection-settings':
      return <ConnectionsView tab={tab} />;
    case 'settings':
      return <SettingsView />;
    case 'release-notes':
      return <ReleaseNotesView />;
    case 'updates':
      return <UpdatesView />;
    case 'history':
      return <ActivityLogView />;
    case 'data-transfer':
      return <DataTransferView />;
    default:
      return <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--color-text-faint)' }}>
        {tab.kind} tab
      </div>;
  }
}
