import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BsonDisplayMode } from '../../../shared/ejson/index.js';
import { ContextMenu, type ContextMenuItem } from '../Common/ContextMenu.js';
import { Chevron } from '../Common/Icon.js';
import type { DocumentRow } from './document-rows.js';
import type { Comparison } from './document-query.js';
import { cellProblem, type Document } from './cell-edit.js';
import { fieldPath, isEmbedded, tableField, type OpenedArray, type ResultColumn } from './result-columns.js';
import {
  cellText, completeDocuments, copyText, selectedText, type CopyCell, type CopyRows, type FetchDocument,
} from './table-clipboard.js';
import type { TableLayout } from './useTableLayout.js';

export type CellFilter = (path: string[], op: Comparison, value: unknown) => void;

export interface TableMenu {
  x: number;
  y: number;
  column: ResultColumn;
  row?: DocumentRow;
}

/** Writing from a cell. `blocked` says why this table cannot be changed now. */
export interface CellEditing {
  blocked: string | null;
  start: (mode: 'value' | 'add' | 'rename', row: DocumentRow, path: string[]) => void;
  setNull: (row: DocumentRow, path: string[]) => void;
  remove: (row: DocumentRow, path: string[]) => void;
  duplicate: (row: DocumentRow) => void;
  /** Rows ticked in the table, for changing one field in all of them. */
  selectedCount: number;
  editSelected: (path: string[]) => void;
}

function editItems(document: Document, row: DocumentRow, path: string[], editing: CellEditing): ContextMenuItem[] {
  const problem = editing.blocked ?? cellProblem(document, path);
  const field = tableField(document, path);
  const parent = field.kind === 'set' && isEmbedded(field.value) ? path : path.slice(0, -1);
  const missing = problem !== null || field.kind !== 'set';
  return [
    { label: 'Edit value…', shortcut: 'Enter', disabled: problem !== null, onSelect: () => editing.start('value', row, path) },
    { label: 'Set to null', disabled: problem !== null || field.value === null, onSelect: () => editing.setNull(row, path) },
    { label: 'Rename field…', disabled: missing, onSelect: () => editing.start('rename', row, path) },
    { label: 'Remove field', danger: true, disabled: missing, onSelect: () => editing.remove(row, path) },
    {
      label: parent.length ? `Add field to ${fieldPath(parent)}…` : 'Add field…',
      disabled: editing.blocked !== null || (parent.length > 0 && cellProblem(document, parent) !== null),
      onSelect: () => editing.start('add', row, parent),
    },
    ...(editing.selectedCount > 1 ? [{
      label: `Edit in ${editing.selectedCount} selected…`,
      disabled: problem !== null,
      onSelect: () => editing.editSelected(path),
    }] : []),
    { label: 'Duplicate document…', separatorBefore: true, disabled: editing.blocked !== null, onSelect: () => editing.duplicate(row) },
  ];
}

export interface TableMenuOptions {
  layout: TableLayout;
  mode: BsonDisplayMode;
  fetchFull: FetchDocument;
  filter?: CellFilter;
  editing?: CellEditing;
  copyPath: (path: string[]) => string;
  /** Set when the column holds an array somewhere on the page. */
  openArray?: (array: OpenedArray) => void;
}

export function copyCell(row: DocumentRow, column: ResultColumn, action: CopyCell, mode: BsonDisplayMode, fetchFull: FetchDocument) {
  void copyText(async () => {
    const documents = await completeDocuments([row], fetchFull);
    return cellText(documents[0]!, column.path, action, mode);
  });
}

export function tableMenuItems(
  { row, column }: TableMenu, { layout, mode, fetchFull, filter, editing, copyPath, openArray }: TableMenuOptions,
): ContextMenuItem[] {
  const { label, path } = column;
  const items: ContextMenuItem[] = [
    { label: 'Copy field name', onSelect: () => void copyText(() => path.at(-1)!) },
    { label: 'Copy field path', onSelect: () => void copyText(() => copyPath(path)) },
  ];
  if (row) {
    const copy = (action: CopyCell) => copyCell(row, column, action, mode, fetchFull);
    items.unshift(
      { label: 'Copy value', onSelect: () => copy('text') },
      { label: 'Copy as BSON', onSelect: () => copy('bson') },
    );
    items.push(
      { label: 'Copy field and value', onSelect: () => copy('pair') },
      { label: 'Copy document', onSelect: () => copy('document') },
    );
    const field = tableField(row.value, path);
    if (filter && field.kind === 'set') {
      const value = field.value;
      const apply = (op: Comparison) => filter(path, op, value);
      items.push(
        { label: 'Filter by this value', separatorBefore: true, onSelect: () => apply('$eq') },
        { label: 'Exclude this value', onSelect: () => apply('$ne') },
      );
      if (value instanceof Date || typeof value === 'number' ||
        (value && typeof value === 'object' && '_bsontype' in value &&
          ['Int32', 'Double', 'Long', 'Decimal128'].includes(String(value._bsontype)))) {
        items.push(
          { label: 'Greater than this value', onSelect: () => apply('$gt') },
          { label: 'Less than this value', onSelect: () => apply('$lt') },
        );
      }
    }
    if (Array.isArray(field.value) && openArray) {
      items.push({
        label: 'Open array as table', separatorBefore: true, onSelect: () => openArray({ path, rowKey: row.key }),
      });
    }
    if (editing && row.value) {
      const edits = editItems(row.value, row, path, editing);
      items[0]!.separatorBefore = true;
      items.unshift(...edits.slice(0, -1));
      items.push(edits.at(-1)!);
    }
  } else {
    if (openArray) {
      items.push({ label: 'Open arrays as table', separatorBefore: true, onSelect: () => openArray({ path }) });
    }
    items.push(
      { label: layout.pinned.has(label) ? 'Unpin column' : 'Pin column', separatorBefore: true, onSelect: () => layout.pin(label) },
      { label: 'Hide column', onSelect: () => layout.toggle(label) },
      { label: 'Fit column to content', onSelect: () => layout.fit(column) },
      { label: 'Fit all columns', onSelect: () => layout.fit() },
      { label: 'Reset layout', onSelect: layout.reset },
    );
  }
  if (column.expandable && !layout.expanded.has(label)) {
    items.push({ label: 'Expand into columns', separatorBefore: true, onSelect: () => layout.expand(label, true) });
  }
  for (let i = path.length; i > 0; i--) {
    const parent = fieldPath(path.slice(0, i));
    if (layout.expanded.has(parent)) {
      items.push({ label: `Collapse ${parent}`, onSelect: () => layout.expand(parent, false) });
    }
  }
  return items;
}

export function CopySelected({ rows, layout, mode, fetchFull }: {
  rows: DocumentRow[]; layout: TableLayout; mode: BsonDisplayMode; fetchFull: FetchDocument;
}) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const copy = (format: CopyRows, header = false) => void copyText(async () =>
    selectedText(await completeDocuments(rows, fetchFull), layout.visible, mode, format, header));
  return (
    <>
      <button className="btn" aria-haspopup="menu" onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        setMenu({ x: rect.left, y: rect.bottom });
      }}>Copy selected ({rows.length}) <Chevron open /></button>
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} items={[
        { label: 'JSON', onSelect: () => copy('JSON') },
        { label: 'CSV with header', separatorBefore: true, onSelect: () => copy('CSV', true) },
        { label: 'CSV without header', onSelect: () => copy('CSV') },
        { label: 'Tab separated with header', separatorBefore: true, onSelect: () => copy('Tab separated', true) },
        { label: 'Tab separated without header', onSelect: () => copy('Tab separated') },
      ]} />}
    </>
  );
}

export function ColumnChooser({ layout, filters }: { layout: TableLayout; filters: string[] }) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!rect) return;
    const outside = (event: PointerEvent) => {
      if (!panel.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) setRect(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setRect(null);
        button.current?.focus();
      }
    };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', escape);
    };
  }, [rect]);
  const filtered = (name: string) => filters.some((key) => key === name || key.startsWith(name + '.'));
  const hidden = layout.all.filter(({ label }) => layout.hidden.has(label));
  const count = hidden.filter(({ label }) => filtered(label)).length;
  return (
    <>
      <button ref={button} className="btn btn-quiet" aria-expanded={!!rect}
        onClick={(event) => setRect(rect ? null : event.currentTarget.getBoundingClientRect())}>
        Columns{hidden.length ? ` · ${hidden.length} hidden` : ''}{count ? ` (${count} filtered)` : ''} <Chevron open />
      </button>
      {rect && createPortal(
        <div ref={panel} role="dialog" aria-label="Columns" style={{
          position: 'fixed', zIndex: 10000, right: Math.max(6, window.innerWidth - rect.right),
          top: Math.max(6, Math.min(window.innerHeight - 390, rect.bottom + 3)), width: 265,
          maxHeight: 'calc(100vh - 16px)', display: 'flex', flexDirection: 'column',
          background: 'var(--color-panel-raised)', border: '1px solid var(--color-border-strong)',
          boxShadow: 'var(--shadow-overlay)', borderRadius: 4, fontSize: 12, padding: 8, color: 'var(--color-text)', fontFamily: 'system-ui',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingLeft: 6 }}>
            <strong>Columns</strong>
            <button className="btn btn-quiet" onClick={layout.showAll}>Show all</button>
          </div>
          <div style={{ maxHeight: 280, overflow: 'auto', margin: '5px 0', borderBlock: '1px solid var(--color-border)' }}>
            {layout.all.map(({ label }) => (
              <label key={label} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: 5, cursor: 'pointer' }}>
                <input type="checkbox" checked={!layout.hidden.has(label)} onChange={() => layout.toggle(label)} />
                <span style={{ flex: 1, overflowWrap: 'anywhere', fontFamily: 'var(--font-mono)' }}>{label}</span>
                {filtered(label) && <span style={{ color: 'var(--color-accent-text)' }}>Filtered</span>}
              </label>
            ))}
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <button className="btn" onClick={() => { layout.fit(); setRect(null); }}>Fit all columns</button>
            <button className="btn" onClick={() => { layout.reset(); setRect(null); }}>Reset layout</button>
          </div>
        </div>, document.body,
      )}
    </>
  );
}
