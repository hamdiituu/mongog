import type { EmptyDatabaseResult } from '../../../shared/domain/namespaces.js';
import { useState } from 'react';
import { useConnectionStore } from '../../stores/connections.js';
import { useSchemaCache } from '../../stores/schema-cache.js';
import { useToastStore } from '../../stores/toasts.js';
import { ActionDialog } from '../Common/ActionDialog.js';

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
}

export type MaintenanceAction =
  | { kind: 'create' | 'empty-database'; database: string; collection?: undefined }
  | { kind: 'view' | 'duplicate' | 'empty-collection'; database: string; collection: string };

export function MaintenanceDialog({ action, connectionId, onClose }: {
  action: MaintenanceAction; connectionId: string; onClose: () => void;
}) {
  const { kind, database, collection } = action;
  const [text, setText] = useState(kind === 'view' ? '[]' : '');
  const [copyDocuments, setCopyDocuments] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [completed, setCompleted] = useState(false);
  const empty = kind === 'empty-collection' || kind === 'empty-database';
  const context = { connectionId, database };
  const target = collection ?? database;
  const title = {
    create: 'Create collection', view: 'Create view', duplicate: 'Duplicate collection',
    'empty-collection': 'Empty collection', 'empty-database': 'Empty database',
  }[kind];
  const description = {
    create: `Create a collection in ${database}. Leave options blank for the defaults.`,
    view: `Create a view of ${database}.${collection}.`,
    duplicate: `Copy options and indexes from ${database}.${collection}.`,
    'empty-collection': `Permanently delete all documents in ${database}.${collection}. Keep indexes, options and validation.`,
    'empty-database': `Permanently delete all documents in ordinary collections in ${database}. Views, system collections and time-series collections are skipped.`,
  }[kind];

  const submit = async (name: string) => {
    if (busy || completed) return;
    setBusy(true);
    setError(null);
    const admin = window.mongog.admin;
    const toast = useToastStore.getState().show;
    try {
      if (empty) {
        const result: { deletedCount: number; results?: EmptyDatabaseResult['results'] } = kind === 'empty-collection'
          ? await admin.emptyCollection({ ...context, collection })
          : await admin.emptyDatabase(context);
        const { deletedCount, results } = result;
        const collections = new Set(results?.map((item) => item.collection) ?? [target]);
        for (const item of collections) useSchemaCache.getState().invalidate(connectionId, database, item);
        useConnectionStore.setState({ documentsChanged: { ...context, collections } });
        const summary = `Deleted ${deletedCount} documents from ${target}.`;
        const failures = results?.flatMap((item) => item.error ? [`${item.collection}: ${item.error.message}`] : []);
        if (failures?.length) {
          setCompleted(true);
          setError([summary, 'Failed collections', ...failures].join('\n'));
          return;
        }
        toast(summary);
      } else {
        if (kind === 'duplicate') {
          await admin.duplicateCollection({ ...context, collection, newName: name, copyDocuments });
        } else if (kind === 'view') {
          await admin.createCollection({ ...context, collection: name, viewOn: collection, pipelineEjson: text });
        } else {
          await admin.createCollection({ ...context, collection: name, optionsEjson: text.trim() || undefined });
        }
        // Refresh failure must not invite resubmitting a successful create.
        const store = useConnectionStore.getState();
        await store.refreshCollections(connectionId, database).catch((cause) =>
          toast(`Created ${name}. Refresh failed: ${errorMessage(cause)}`, 'error'));
        if (!useConnectionStore.getState().expandedDatabaseIds.has(`${connectionId}:${database}`)) {
          store.toggleDatabase(connectionId, database);
        }
      }
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ActionDialog
      title={title}
      description={completed ? 'Database emptying finished with errors.' : description}
      inputLabel={empty ? `Type "${target}" to confirm` : kind === 'view' ? 'View name' : 'New collection name'}
      requiredValue={empty ? target : undefined}
      confirmLabel={empty ? 'Empty permanently' : kind === 'duplicate' ? 'Duplicate' : 'Create'}
      completed={completed}
      danger={empty}
      busy={busy}
      error={error}
      onCancel={onClose}
      onConfirm={(name) => void submit(name)}
    >
      {(kind === 'create' || kind === 'view') && (
        <label style={{ display: 'block', marginTop: 12, fontSize: 12 }}>
          {kind === 'view' ? 'Pipeline (Extended JSON)' : 'Options (Extended JSON)'}
          <textarea
            rows={6} placeholder={kind === 'create' ? '{ "capped": true, "size": 1048576 }' : undefined} disabled={busy} value={text} onChange={(event) => setText(event.target.value)}
            style={{
              width: '100%', boxSizing: 'border-box', marginTop: 5, resize: 'vertical', padding: 8,
              background: 'var(--color-input)', color: 'var(--color-text)', fontFamily: 'var(--font-mono)',
              border: '1px solid var(--color-border-strong)', borderRadius: 3,
            }}
          />
        </label>
      )}
      {kind === 'duplicate' && (
        <label style={{ display: 'block', marginTop: 12, fontSize: 12 }}>
          <input type="checkbox" disabled={busy} checked={copyDocuments}
            onChange={(event) => setCopyDocuments(event.target.checked)} /> Copy documents
        </label>
      )}
    </ActionDialog>
  );
}
