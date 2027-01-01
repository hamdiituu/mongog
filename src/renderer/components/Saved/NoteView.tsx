import { useEffect, useRef, useState } from 'react';
import type { editor } from 'monaco-editor';
import type { ApplicationSettings, WorkspaceTab } from '../../../shared/domain/index.js';
import { containsKnownSecretMaterial } from '../../../shared/redaction/index.js';
import { bootMonaco } from '../../monaco/boot.js';
import { attachQueryWheelZoom } from '../../monaco/query-wheel-zoom.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useWorkspaceStore } from '../../stores/workspace.js';
import { getMonacoTheme } from '../../theme.js';
import { SavedActions } from './SavedActions.js';

function options(settings: ApplicationSettings['editor']): editor.IEditorOptions {
  return {
    fontSize: settings.fontSize,
    minimap: { enabled: settings.minimap },
    wordWrap: settings.wordWrap ? 'on' : 'off',
  };
}

export function NoteView({ tab }: { tab: WorkspaceTab }) {
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<editor.IStandaloneCodeEditor | null>(null);
  const settings = useSettingsStore(state => state.settings.editor);
  const [failed, setFailed] = useState(false);
  const id = tab.id;

  useEffect(() => {
    let disposed = false;
    let detach: (() => void) | undefined;
    void bootMonaco().then(monaco => {
      if (disposed || !host.current) return;
      const workspace = useWorkspaceStore.getState();
      const current = workspace.tabs.find(candidate => candidate.id === id);
      if (!current) return;
      const preferences = useSettingsStore.getState().settings.editor;
      const view = monaco.editor.create(host.current, {
        ...options(preferences),
        value: current.editorContent ?? '', language: 'plaintext', ariaLabel: 'Note editor',
        automaticLayout: true, theme: getMonacoTheme(), scrollBeyondLastLine: false,
        detectIndentation: false, tabSize: preferences.tabSize, mouseWheelZoom: false,
        wordBasedSuggestions: 'off', quickSuggestions: false,
      });
      instance.current = view;
      view.onDidChangeModelContent(() => {
        useWorkspaceStore.getState().updateTab(id, { editorContent: view.getValue(), dirty: true });
      });
      detach = attachQueryWheelZoom(host.current, {
        isMac: /Mac/i.test(navigator.platform),
        getPreferences: () => {
          const { loaded, settings: { editor } } = useSettingsStore.getState();
          return { fontSize: editor.fontSize, enabled: loaded && editor.mouseWheelZoom };
        },
        setFontSize: value => { void useSettingsStore.getState().setEditorFontSize(value); },
      });
      if (workspace.activeTabId === id) view.focus();
    }).catch(() => { if (!disposed) setFailed(true); });
    return () => {
      disposed = true;
      detach?.();
      instance.current?.dispose();
      instance.current = null;
    };
  }, [id]);

  useEffect(() => {
    instance.current?.updateOptions(options(settings));
    instance.current?.getModel()?.updateOptions({ tabSize: settings.tabSize });
  }, [settings]);

  return (
    <>
      <div className="note-toolbar">
        <SavedActions tab={tab} surface="note" />
        {containsKnownSecretMaterial(tab.editorContent) && (
          <span role="status" style={{ color: 'var(--color-danger)' }}>Remove credentials to save or restore this draft.</span>
        )}
      </div>
      {failed && <div role="alert">Could not load the note editor.</div>}
      <div className="note-editor" data-testid="note-editor" ref={host} />
    </>
  );
}
