import { useCallback, useEffect, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type * as Monaco from 'monaco-editor';
import { bootMonaco } from '../../monaco/boot.js';
import { attachQueryWheelZoom } from '../../monaco/query-wheel-zoom.js';
import { useWorkspaceStore } from '../../stores/workspace.js';
import { useConnectionStore } from '../../stores/connections.js';
import { useEditorContext } from '../../stores/editor-context.js';
import { useSettingsStore } from '../../stores/settings.js';
import { orderCatalogEntries } from '../../catalog-order.js';
import { getMonacoTheme } from '../../theme.js';
import { SavedActions } from '../Saved/SavedActions.js';
import { explainSource, parseScript, statementAtOffset } from '../../../features/script-analysis/index.js';
import { cancelQueryExecution } from '../../query-cancellation.js';
import { RUN_SHORTCUT, RUN_STATEMENT_SHORTCUT } from '../../keyboard-shortcut.js';
import { confirmAction } from '../../confirm-action.js';
import { useToastStore } from '../../stores/toasts.js';
import { QueryHistory } from './QueryHistory.js';

/** The whole script or selection, the statement at the cursor, or that statement's query plan. */
type RunTarget = 'script' | 'statement' | 'explain';

const s: Record<string, React.CSSProperties> = {
  container: {
    display: 'flex', flexDirection: 'column', width: '100%', height: '100%',
    minWidth: 0, minHeight: 0, overflow: 'hidden',
  },
  toolbar: {
    display: 'flex', gap: 6, padding: '5px 10px', background: 'var(--color-panel)',
    borderBottom: '1px solid var(--color-border)', alignItems: 'center', flexShrink: 0, flexWrap: 'wrap',
  },
  select: {
    background: 'var(--color-input-soft)', color: 'var(--color-text)', border: '1px solid var(--color-border-strong)',
    height: 26, padding: '2px 6px', borderRadius: 4, fontSize: 12, maxWidth: 200,
  },
  error: { fontSize: 12, color: 'var(--color-danger)', maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis' },
  editor: { flex: 1, width: '100%', minWidth: 0, minHeight: 0, overflow: 'hidden' },
};

const DEFAULT_CODE = `// Select a connection, then run with Cmd/Ctrl+Enter.
// If text is selected, only the selection is executed.
// Cmd/Ctrl+Shift+Enter runs only the statement at the cursor.
// Database calls wait automatically; await is optional.
const coll = db.collection("mycollection");
coll.find({}).limit(5);
`;

export function QueryEditor({
  tabId,
  active,
  contextLocked = false,
}: {
  tabId: string;
  active: boolean;
  contextLocked?: boolean;
}) {
  const editorHost = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const runRef = useRef<(target?: RunTarget) => Promise<void>>(async () => undefined);
  const cancelRef = useRef<() => Promise<void>>(async () => undefined);

  // Select only this tab: hidden editors stay mounted and must not re-render
  // when another tab's content changes.
  const activeTab = useWorkspaceStore((state) => state.tabs.find((tab) => tab.id === tabId));
  const {
    updateTab,
    prepareExecution,
    setExecutionId,
    failExecution,
    clearResults,
  } = useWorkspaceStore(useShallow((state) => ({
    updateTab: state.updateTab,
    prepareExecution: state.prepareExecution,
    setExecutionId: state.setExecutionId,
    failExecution: state.failExecution,
    clearResults: state.clearResults,
  })));
  const { connected, databases, profiles, loadDatabases, connect } = useConnectionStore(useShallow((state) => ({
    connected: state.connected,
    databases: state.databases,
    profiles: state.profiles,
    loadDatabases: state.loadDatabases,
    connect: state.connect,
  })));
  const globalPageSize = useSettingsStore((state) => state.settings.execution.pageSize);
  const editorFontSize = useSettingsStore((state) => state.settings.editor.fontSize);
  const databaseOrder = useSettingsStore((state) => state.settings.catalog.databaseOrder);

  const selectedConnId = activeTab?.connectionId ?? null;
  const selectedDb = activeTab?.database ?? null;
  const orderedDatabases = selectedConnId
    ? orderCatalogEntries(databases[selectedConnId] ?? [], databaseOrder)
    : [];
  const execution = useWorkspaceStore((state) => state.results[tabId]);
  const querySurfaceActive = activeTab?.kind === 'query' || (
    activeTab?.kind === 'collection' && activeTab.collectionViewMode === 'query'
  );
  const isBusy = execution?.status === 'starting' ||
    execution?.status === 'running' ||
    execution?.status === 'cancelling';
  const selectedIsConnected = !!(selectedConnId && connected[selectedConnId]);

  useEffect(() => {
    if (!active) return;
    useEditorContext.getState().setContext(selectedConnId, selectedDb);
    if (selectedConnId) void loadDatabases(selectedConnId);
  }, [active, selectedConnId, selectedDb, loadDatabases]);

  // Returning to a retained tab: the editor was laid out while hidden.
  useEffect(() => {
    if (!active) return;
    editorRef.current?.layout();
    editorRef.current?.focus();
  }, [active]);

  const handleRun = useCallback(async (target: RunTarget = 'script') => {
    if (!activeTab || !querySurfaceActive || !selectedConnId || !selectedIsConnected) return;
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model) return;

    const selection = editor.getSelection();
    let source = model.getValue();
    let sourceOffset = { line: 0, column: 0 };
    if (target !== 'script') {
      const position = editor.getPosition();
      const statement = position && statementAtOffset(parseScript(source), model.getOffsetAt(position));
      if (!statement) return;
      if (target === 'explain') {
        const explained = explainSource(statement.text);
        if (!explained) {
          useToastStore.getState().show('Place the cursor in a find or aggregate statement to explain it.', 'error');
          return;
        }
        source = explained;
      } else source = statement.text;
      sourceOffset = { line: statement.range.startLine - 1, column: statement.range.startCol - 1 };
    } else if (selection && !selection.isEmpty()) {
      source = model.getValueInRange(selection);
      sourceOffset = { line: selection.startLineNumber - 1, column: selection.startColumn - 1 };
    }
    if (!source.trim()) return;

    const tabId = activeTab.id;
    const runId = crypto.randomUUID();
    const previous = useWorkspaceStore.getState().results[tabId];
    if (
      previous?.executionId &&
      previous.connectionId &&
      (previous.status === 'starting' ||
        previous.status === 'running' ||
        previous.status === 'cancelling')
    ) {
      await window.mongog.query.cancel(previous.connectionId, previous.executionId).catch(() => undefined);
    }
    if (previous?.connectionId) {
      await window.mongog.query.closeOwner(previous.connectionId, tabId).catch(() => undefined);
    }

    prepareExecution(tabId, selectedConnId, runId, model.getValue());
    const profile = profiles.find((candidate) => candidate.id === selectedConnId);
    const database = activeTab.database ?? profile?.defaultDatabase ?? 'admin';

    try {
      const response = await window.mongog.query.execute({
        connectionId: selectedConnId,
        tabId,
        runId,
        database,
        mode: activeTab.mode ?? 'query',
        source,
        sourceOffset,
        pageSize: globalPageSize,
      });
      setExecutionId(tabId, runId, response.executionId);
      const latest = useWorkspaceStore.getState().results[tabId];
      if (latest?.status === 'cancelling') await cancelQueryExecution(tabId);
      if (!activeTab.customTitle && activeTab.title === 'Untitled') {
        updateTab(tabId, { title: `${database} query` });
      }
    } catch (err) {
      failExecution(tabId, runId, errorMessage(err));
    }
  }, [
    activeTab,
    querySurfaceActive,
    selectedConnId,
    selectedIsConnected,
    profiles,
    globalPageSize,
    prepareExecution,
    setExecutionId,
    updateTab,
    failExecution,
  ]);

  const handleCancel = useCallback(async () => {
    if (!activeTab) return;
    await cancelQueryExecution(activeTab.id);
  }, [activeTab]);

  runRef.current = handleRun;
  cancelRef.current = handleCancel;

  useEffect(() => {
    let disposed = false;
    let editor: Monaco.editor.IStandaloneCodeEditor | null = null;
    let model: Monaco.editor.ITextModel | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let layoutFrame: number | null = null;
    let disposeWheelZoom: (() => void) | null = null;
    void bootMonaco().then((monaco) => {
      if (disposed || !editorHost.current) return;
      const tab = useWorkspaceStore.getState().tabs
        .find((candidate) => candidate.id === tabId);
      model = monaco.editor.createModel(tab?.editorContent ?? DEFAULT_CODE, 'typescript',
        monaco.Uri.parse(`mongog-query://editor/${encodeURIComponent(tabId)}.ts`));
      editor = monaco.editor.create(editorHost.current, {
        model,
        theme: getMonacoTheme(),
        automaticLayout: true,
        minimap: { enabled: false },
        fontSize: useSettingsStore.getState().settings.editor.fontSize,
        mouseWheelZoom: false,
        scrollBeyondLastLine: false,
      });
      editor.addCommand(
        monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter,
        () => void runRef.current(),
      );
      editor.addCommand(
        monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Enter,
        () => void runRef.current('statement'),
      );
      editor.addCommand(monaco.KeyCode.Escape, () => void cancelRef.current());
      editor.onDidChangeModelContent(() => {
        if (!tab) return;
        updateTab(tab.id, { editorContent: editor!.getValue(), dirty: true });
      });
      editorRef.current = editor;
      disposeWheelZoom = attachQueryWheelZoom(editorHost.current, {
        isMac: /Mac/i.test(navigator.platform),
        getPreferences: () => {
          const state = useSettingsStore.getState();
          return { fontSize: state.settings.editor.fontSize, enabled: state.loaded && state.settings.editor.mouseWheelZoom };
        },
        setFontSize: (fontSize) => { void useSettingsStore.getState().setEditorFontSize(fontSize); },
      });
      resizeObserver = new ResizeObserver(() => editor?.layout());
      resizeObserver.observe(editorHost.current);
      const shouldAutoExecute = tab?.autoExecuteOnOpen === true;
      if (shouldAutoExecute && tab) {
        updateTab(tab.id, { autoExecuteOnOpen: undefined });
      }
      const connectedAtOpen = !!(
        shouldAutoExecute &&
        tab?.connectionId &&
        useConnectionStore.getState().connected[tab.connectionId]
      );
      layoutFrame = requestAnimationFrame(() => {
        editor?.layout();
        if (connectedAtOpen) void runRef.current();
      });
      if (useWorkspaceStore.getState().activeTabId === tabId) editor.focus();
    });
    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      disposeWheelZoom?.();
      if (layoutFrame !== null) cancelAnimationFrame(layoutFrame);
      editor?.dispose();
      model?.dispose();
      if (editorRef.current === editor) editorRef.current = null;
    };
  }, [tabId, updateTab]);

  useEffect(() => {
    editorRef.current?.updateOptions({ fontSize: editorFontSize });
  }, [editorFontSize]);

  useEffect(() => {
    if (!editorRef.current || activeTab?.editorContent === undefined) return;
    const current = editorRef.current.getValue();
    if (current !== activeTab.editorContent) {
      editorRef.current.setValue(activeTab.editorContent);
    }
  }, [activeTab?.editorContent]);

  useEffect(() => {
    let disposed = false;
    void bootMonaco().then((monaco) => {
      if (disposed) return;
      const model = editorRef.current?.getModel();
      if (!model) return;
      const markers: Monaco.editor.IMarkerData[] = (execution?.statementErrors ?? []).map((item) => ({
        severity: monaco.MarkerSeverity.Error,
        message: `${item.error.category}: ${item.error.message}${
          item.error.hint ? `\n${item.error.hint}` : ''
        }`,
        startLineNumber: Math.max(1, item.range.startLine),
        startColumn: Math.max(1, item.range.startCol),
        endLineNumber: Math.max(item.range.startLine, item.range.endLine),
        endColumn: item.range.startLine === item.range.endLine
          ? Math.max(item.range.startCol + 1, item.range.endCol)
          : Math.max(1, item.range.endCol),
      }));
      monaco.editor.setModelMarkers(model, 'mongog-query-execution', markers);
    });
    return () => {
      disposed = true;
    };
  }, [tabId, execution?.statementErrors]);

  const handleConnectionChange = (connectionId: string) => {
    if (!activeTab || contextLocked) return;
    const oldConnectionId = activeTab.connectionId;
    if (oldConnectionId) {
      void window.mongog.query.closeOwner(oldConnectionId, activeTab.id);
    }
    clearResults(activeTab.id);
    const profile = profiles.find((candidate) => candidate.id === connectionId);
    updateTab(activeTab.id, {
      connectionId: connectionId || null,
      database: profile?.defaultDatabase ?? 'admin',
      ...(activeTab.savedItemId ? { dirty: true } : {}),
    });
    if (connectionId) void loadDatabases(connectionId);
  };

  const selectedQueryText = () => {
    const editor = editorRef.current;
    const selection = editor?.getSelection();
    const model = editor?.getModel();
    if (!selection || selection.isEmpty() || !model) return null;
    return model.getValueInRange(selection);
  };

  return (
    <div data-testid="query-editor" style={s.container}>
      <div style={s.toolbar}>
        <select
          aria-label="Connection"
          style={s.select}
          value={selectedConnId ?? ''}
          onChange={(event) => handleConnectionChange(event.target.value)}
          disabled={contextLocked || isBusy}
          title={contextLocked ? 'Connection is locked to this collection' : undefined}
        >
          <option value="">Choose a connection</option>
          {profiles.map((profile) => (
            <option key={profile.id} value={profile.id}>
              {profile.name}{connected[profile.id] ? '' : ' (offline)'}
            </option>
          ))}
        </select>

        {selectedConnId && (
          <select
            aria-label="Database"
            style={s.select}
            value={activeTab?.database ?? 'admin'}
            onChange={(event) => {
              if (!contextLocked) updateTab(activeTab!.id, {
                database: event.target.value,
                ...(activeTab?.savedItemId ? { dirty: true } : {}),
              });
            }}
            disabled={contextLocked || isBusy}
            title={contextLocked ? 'Database is locked to this collection' : undefined}
          >
            <option value="admin">admin</option>
            {activeTab?.database && activeTab.database !== 'admin' && !orderedDatabases.some((database) => database.name === activeTab.database) && (
              <option value={activeTab.database}>{activeTab.database}</option>
            )}
            {orderedDatabases
              .filter((database) => database.name !== 'admin')
              .map((database) => (
                <option key={database.name} value={database.name}>{database.name}</option>
              ))}
          </select>
        )}

        <select
          aria-label="Execution mode"
          style={s.select}
          value={activeTab?.mode ?? 'query'}
          onChange={async (event) => {
            if (!activeTab) return;
            const mode = event.target.value as 'query' | 'trusted';
            if (
              mode === 'trusted' &&
              !await confirmAction(
                'Trusted mode is equivalent to running trusted local code; it is not a security sandbox. Continue?',
              )
            ) return;
            updateTab(activeTab.id, { mode, ...(activeTab.savedItemId ? { dirty: true } : {}) });
          }}
          disabled={isBusy}
        >
          <option value="query">Query mode</option>
          <option value="trusted">Trusted mode</option>
        </select>

        {activeTab && <SavedActions tab={activeTab} surface="query" getSelection={selectedQueryText} />}

        {selectedConnId && !selectedIsConnected && (
          <button
            className="btn"
            onClick={() => void connect(selectedConnId)}
            disabled={isBusy}
          >
            Connect
          </button>
        )}

        <button
          className="btn btn-primary"
          onClick={() => void handleRun()}
          disabled={!selectedIsConnected || isBusy}
          title="Runs the current selection, or the full editor when there is no selection"
        >
          {'Run '}<kbd>{RUN_SHORTCUT}</kbd>
        </button>
        <button
          className="btn"
          onClick={() => void handleRun('statement')}
          disabled={!selectedIsConnected || isBusy}
          title="Runs only the statement at the cursor"
        >
          {'Statement '}<kbd>{RUN_STATEMENT_SHORTCUT}</kbd>
        </button>
        <button
          className="btn"
          onClick={() => void handleRun('explain')}
          disabled={!selectedIsConnected || isBusy}
          title="Runs the find or aggregate statement at the cursor and shows its query plan"
        >
          Explain
        </button>
        {selectedConnId && <QueryHistory connectionId={selectedConnId} />}
        {isBusy && (
          <button className="btn" onClick={() => void handleCancel()}>Cancel (Esc)</button>
        )}

        {execution?.error && <span style={s.error} title={execution.error}>{execution.error}</span>}
      </div>
      <div data-testid="query-editor-surface" ref={editorHost} style={s.editor} />
    </div>
  );
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}
