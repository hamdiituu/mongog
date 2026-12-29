import { useState } from 'react';
import { renderBson } from '../../../shared/ejson/index.js';
import { confirmAction } from '../../confirm-action.js';
import { useSchemaCache } from '../../stores/schema-cache.js';
import { useToastStore } from '../../stores/toasts.js';
import { cellProblem, renameField, type FieldChange } from './cell-edit.js';
import type { CellEdit } from './CellEditor.js';
import { createDocumentRow, errorMessage, type DocumentRow } from './document-rows.js';
import { fieldPath } from './result-columns.js';
import type { FetchDocument } from './table-clipboard.js';
import type { CellEditing } from './TableActions.js';

/** Writes single fields from the Documents table. */
export function useCellEditing({
  namespace, blocked, fetchFull, refreshRow, onWritten, onDuplicate, selectedCount, onEditSelected,
}: {
  namespace: { connectionId: string; database: string; collection: string };
  blocked: string | null;
  fetchFull: FetchDocument;
  refreshRow: (row: DocumentRow) => Promise<DocumentRow | null>;
  onWritten: (row: DocumentRow) => void;
  onDuplicate: (document: Record<string, unknown>) => void;
  selectedCount: number;
  onEditSelected: (path: string[]) => void;
}) {
  const [edit, setEdit] = useState<CellEdit | null>(null);
  const toast = (message: string, kind?: 'error') => useToastStore.getState().show(message, kind);

  const complete = async (row: DocumentRow): Promise<DocumentRow> => {
    if (!row.envelope.truncated) return row;
    const full = createDocumentRow(await fetchFull(row.envelope), row.absoluteIndex);
    if (!full.value) throw new Error('Full document unavailable. Refresh and try again.');
    return { ...full, key: row.key };
  };

  /** Fails without writing when the document changed after it was loaded. */
  const write = async (row: DocumentRow, change: FieldChange) => {
    const original = row.envelope.ejson;
    if (change.kind === 'rename') {
      await window.mongog.query.collectionReplace({
        ...namespace,
        originalDocumentEjson: original,
        documentEjson: renderBson(renameField(row.value!, change.path, change.name), 'canonical', false),
      });
    } else {
      const path = change.path.join('.');
      const result = await window.mongog.query.collectionBulkUpdate({
        ...namespace,
        originalDocumentsEjson: [original],
        change: change.kind === 'set'
          ? { kind: 'field', path, operation: 'set', valueEjson: change.valueEjson }
          : { kind: 'field', path, operation: 'unset' },
      });
      const item = result.items[0];
      if (item?.status === 'error') throw item.error;
    }
    useSchemaCache.getState().invalidate(namespace.connectionId, namespace.database, namespace.collection);
    // The write succeeded; a failed read must not look like a failed write.
    try {
      const next = await refreshRow(row);
      if (next) onWritten(next);
      toast(`${fieldPath(change.path)} ${change.kind === 'set' ? 'saved' : change.kind === 'unset' ? 'removed' : 'renamed'}.`);
    } catch (caught) {
      toast(`Saved, but the row could not be read again. ${errorMessage(caught)}`, 'error');
    }
  };

  const run = async (action: () => Promise<void>) => {
    if (blocked) return toast(blocked, 'error');
    try {
      await action();
    } catch (caught) {
      toast(errorMessage(caught), 'error');
    }
  };

  const editing: CellEditing = {
    blocked,
    selectedCount,
    editSelected: onEditSelected,
    start: (mode, row, path) => {
      const cell = document.activeElement instanceof HTMLTableCellElement ? document.activeElement : null;
      const rect = cell?.getBoundingClientRect() ?? new DOMRect(window.innerWidth / 3, window.innerHeight / 3);
      void run(async () => {
        // An untouched editor is already closed by the click that led here.
        if (edit) throw new Error('Save or cancel the open edit first.');
        const full = await complete(row);
        const problem = mode === 'add' ? null : cellProblem(full.value!, path);
        if (problem) throw new Error(problem);
        setEdit({ mode, row: full, path, rect, cell });
      });
    },
    setNull: (row, path) => void run(async () => {
      if (!await confirmAction(`Replace the value of ${fieldPath(path)} in this document with null?`)) return;
      await write(await complete(row), { kind: 'set', path, valueEjson: 'null' });
    }),
    remove: (row, path) => void run(async () => {
      if (!await confirmAction(`Remove ${fieldPath(path)} and its value from this document?`)) return;
      await write(await complete(row), { kind: 'unset', path });
    }),
    duplicate: (row) => void run(async () => onDuplicate((await complete(row)).value!)),
  };

  return { editing, edit, closeEdit: () => setEdit(null), write };
}
