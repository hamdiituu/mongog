import { memo, useCallback, useMemo, useEffect, useRef, useState } from 'react';
import type { BsonDisplayMode } from '../../../shared/ejson/index.js';
import type { ColumnSortDirection } from '../../collection-column-sort.js';
import { BsonTableCell } from '../Common/BsonTableCell.js';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ContextMenu } from '../Common/ContextMenu.js';
import {
  arrayColumns, arrayRows, ELEMENT_COLUMN, fieldPath, hasArray, PARENT_ID_COLUMN, tableField,
  type OpenedArray, type ResultColumn,
} from './result-columns.js';
import { filteredFields, simplePath } from './document-query.js';
import { useTableLayout } from './useTableLayout.js';
import { copyRows, type FetchDocument } from './table-clipboard.js';
import {
  ColumnChooser, CopySelected, copyCell, tableMenuItems, type CellEditing, type CellFilter, type TableMenu,
} from './TableActions.js';
import { PageInspector, type PageView } from './PageInspector.js';
import { ColumnFilterInput } from './ColumnFilterInput.js';
import {
  ColumnDragGripIcon,
  ColumnSortIcon,
  SelectionCheckbox,
} from './CollectionViewParts.js';
import { s } from './collection-view-styles.js';
import { columnSortLabel, type DocumentRow } from './document-rows.js';

const COLUMN_DRAG_MIME = 'application/x-mongog-collection-column';
const ROW_NUMBER_WIDTH = 70;
// Opening a document shows a panel that can cover the clicked cell, so the
// first click of a double-click must not open it.
const OPEN_DELAY_MS = 250;

const ARROWS: Record<string, [row: number, column: number]> = {
  ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
};

function focusNeighbour(cell: HTMLTableCellElement, [rows, columns]: [number, number]) {
  const row = cell.parentElement as HTMLTableRowElement;
  const target = rows < 0 ? row.previousElementSibling : rows > 0 ? row.nextElementSibling : row;
  const next = (target as HTMLTableRowElement | null)?.cells?.[cell.cellIndex + columns];
  if (!next?.dataset.fieldPath) return;
  next.focus({ preventScroll: true });
  next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function columnWidthOf(widths: Record<string, number>, column: string): number {
  return Object.hasOwn(widths, column) ? widths[column]! : (column === '_id' ? 220 : 180);
}

/**
 * Memoized because every cell serializes and highlights its BSON value: without
 * it, each keystroke in a filter or each pixel of a column resize would redo
 * that work for the whole page.
 */
const DocumentTableRow = memo(function DocumentTableRow({
  row,
  columns,
  onMenu,
  onCopy,
  displayMode,
  open,
  selected,
  selectionDisabled,
  onOpen,
  onToggle,
  onEdit,
  pinned,
}: {
  row: DocumentRow;
  columns: ResultColumn[];
  onMenu: (menu: TableMenu) => void;
  onCopy?: (row: DocumentRow, column: ResultColumn) => void;
  displayMode: BsonDisplayMode;
  open: boolean;
  selected: boolean;
  selectionDisabled: boolean;
  onOpen: (row: DocumentRow, clicks?: number) => void;
  onToggle: (row: DocumentRow) => void;
  onEdit?: (row: DocumentRow, column: ResultColumn) => void;
  /** Left offset of every pinned column. */
  pinned: Map<string, number>;
}) {
  return (
    <tr
      className="documents-row"
      aria-selected={selected}
      aria-current={open || undefined}
      style={{
        ...s.row, height: 27,
        ...(open ? s.selectedRow : {}),
        ...(selected ? s.bulkSelectedRow : {}),
      }}
      onClick={(event) => onOpen(row, event.detail)}
    >
      <td className={pinned.size ? 'pinned-cell' : undefined}
        style={{ ...s.td, ...s.rowNumber, width: ROW_NUMBER_WIDTH, ...(pinned.size ? { left: 0 } : {}) }}>
        <div style={s.selectionCell}>
          <input
            type="checkbox"
            aria-label={`Select document row ${row.absoluteIndex + 1}`}
            checked={selected}
            disabled={selectionDisabled}
            onClick={(event) => event.stopPropagation()}
            onChange={() => onToggle(row)}
          />
          <span>{row.absoluteIndex + 1}</span>
        </div>
      </td>
      {row.value === null ? (
        <td style={s.td} colSpan={Math.max(1, columns.length)}>
          {row.envelope.truncated ? 'Truncated preview · open to load full document' : 'Document unavailable'}
        </td>
      ) : columns.map((column) => (
        <td key={column.label} tabIndex={-1}
          className={pinned.has(column.label) ? 'documents-cell pinned-cell' : 'documents-cell'}
          style={{ ...s.td, fontFamily: 'var(--font-mono)', userSelect: 'text', left: pinned.get(column.label) }}
          data-field-path={column.label}
          onDoubleClick={onEdit && (() => onEdit(row, column))}
          onContextMenu={(event) => {
            event.preventDefault();
            event.currentTarget.focus({ preventScroll: true });
            onMenu({ row, column, x: event.clientX, y: event.clientY });
          }}
          onKeyDown={(event) => {
            if (onCopy && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c' && !window.getSelection()?.toString()) {
              event.preventDefault();
              onCopy(row, column);
            } else if (event.metaKey || event.ctrlKey || event.altKey) {
              return;
            } else if (ARROWS[event.key]) {
              event.preventDefault();
              focusNeighbour(event.currentTarget, ARROWS[event.key]!);
            } else if (onEdit && (event.key === 'Enter' || event.key === 'F2')) {
              event.preventDefault();
              onEdit(row, column);
            }
          }}>
          <BsonTableCell field={tableField(row.value, column.path)} mode={displayMode} />
        </td>
      ))}
    </tr>
  );
});

/** One page of documents with sortable, filterable, resizable and reorderable columns. */
const TEXT_FIELDS = 'input, textarea, select, [contenteditable], .monaco-editor, [role="textbox"], [role="dialog"], dialog';

/** WebKit sends a paste event outside text fields only if `beforepaste` was handled. */
function allowPaste(region: HTMLElement) {
  const listen = (event: Event) => {
    if (!(event.target as HTMLElement).closest(TEXT_FIELDS)) event.preventDefault();
  };
  region.addEventListener('beforepaste', listen);
  return () => region.removeEventListener('beforepaste', listen);
}

export function DocumentsTable({
  browser, columns: names, rows, loading, displayMode, openRowKey, selectedRowKeys,
  selectionDisabled, onOpenRow, onToggleRow, onToggleAllRows, fetchFull, view, onView, editing,
  fill = !!browser, copyPath = fieldPath, breadcrumb,
}: {
  browser?: {
    connectionId: string;
    database: string;
    collection: string;
    sortIndicators: Map<string, { direction: ColumnSortDirection; priority: number }>;
    columnFilters: Record<string, string>;
    columnFilterErrors: Record<string, string>;
    appliedFilter: string;
    onSortColumn: (column: string) => void;
    onMoveColumn: (source: string, target: string) => void;
    onReset: () => void;
    onColumnFilterChange: (column: string, value: string) => void;
    onApplyFilters: () => void;
    onClearFilters?: () => void;
    onCellFilter?: CellFilter;
    onPasteDocuments: (text?: string) => void;
    pasteBlocked: string | null;
  };
  columns: string[];
  rows: DocumentRow[];
  loading: boolean;
  displayMode: BsonDisplayMode;
  openRowKey: string | null;
  selectedRowKeys: Set<string>;
  selectionDisabled: boolean;
  onOpenRow: (row: DocumentRow) => void;
  onToggleRow: (row: DocumentRow) => void;
  onToggleAllRows: () => void;
  fetchFull: FetchDocument;
  view: PageView;
  onView: (view: PageView) => void;
  editing?: CellEditing;
  /** Use the whole height. Query results sit in cards with a fixed height. */
  fill?: boolean;
  copyPath?: (path: string[]) => string;
  breadcrumb?: React.ReactNode;
}) {
  const [array, setArray] = useState<OpenedArray | null>(null);
  const layout = useTableLayout(names, rows, displayMode, browser?.onMoveColumn, browser?.onReset);
  const { widths: columnWidths, setWidths: setColumnWidths, visible: columns } = layout;
  const [menu, setMenu] = useState<TableMenu | null>(null);
  const filters = useMemo(() => filteredFields(browser?.appliedFilter ?? '{}'), [browser?.appliedFilter]);
  const selected = rows.filter((row) => selectedRowKeys.has(row.key));
  const scroll = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({
    count: rows.length, getScrollElement: () => scroll.current, estimateSize: () => 27,
    overscan: 8, enabled: !browser && view === 'Table',
  });
  const items = virtual.getVirtualItems();
  const first = items[0]?.index ?? 0;
  const shown = browser ? rows : rows.slice(first, first + items.length);
  const spacer = (count: number) => count > 0 && (
    <tr aria-hidden="true"><td colSpan={columns.length + 1} style={{ height: count * 27, padding: 0 }} /></tr>
  );
  const [draggedColumn, setDraggedColumn] = useState<string | null>(null);
  const widthOf = (column: string) => columnWidthOf(columnWidths, column);
  const pinned = useMemo(() => {
    const offsets = new Map<string, number>();
    let left = ROW_NUMBER_WIDTH;
    for (const { label } of columns) {
      if (!layout.pinned.has(label)) break;
      offsets.set(label, left);
      left += columnWidthOf(columnWidths, label);
    }
    return offsets;
  }, [columns, columnWidths, layout.pinned]);
  const allRowsSelected = rows.length > 0 && rows.every((row) => selectedRowKeys.has(row.key));

  // Rows and filter inputs are memoized; give them handlers whose identity never changes.
  const handlers = useRef({ onOpenRow, onToggleRow, browser, fetchFull, displayMode, editing, openRowKey });
  useEffect(() => {
    handlers.current = { onOpenRow, onToggleRow, browser, fetchFull, displayMode, editing, openRowKey };
  });
  const opening = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pasting = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => {
    clearTimeout(opening.current);
    clearTimeout(pasting.current);
  }, []);
  const openRow = useCallback((row: DocumentRow, clicks = 1) => {
    const { editing: edits, openRowKey: open } = handlers.current;
    if (!edits) return handlers.current.onOpenRow(row);
    if (clicks > 1) return;
    clearTimeout(opening.current);
    if (open !== null) return handlers.current.onOpenRow(row);
    opening.current = setTimeout(() => handlers.current.onOpenRow(row), OPEN_DELAY_MS);
  }, []);
  const editCell = useCallback((row: DocumentRow, column: ResultColumn) => {
    clearTimeout(opening.current);
    handlers.current.editing?.start('value', row, column.path);
  }, []);
  const toggleRow = useCallback((row: DocumentRow) => handlers.current.onToggleRow(row), []);
  const changeColumnFilter = useCallback(
    (column: string, value: string) => handlers.current.browser?.onColumnFilterChange(column, value),
    [],
  );
  const applyFilters = useCallback(() => handlers.current.browser?.onApplyFilters(), []);

  const copy = useCallback((row: DocumentRow, column: ResultColumn) => {
    copyCell(row, column, 'text', handlers.current.displayMode, handlers.current.fetchFull);
  }, []);

  const beginColumnResize = (event: React.PointerEvent, column: string) => {
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = widthOf(column);
    const onMove = (moveEvent: PointerEvent) => {
      const width = Math.max(90, Math.min(720, startWidth + moveEvent.clientX - startX));
      setColumnWidths((current) => ({ ...current, [column]: width }));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
  };

  if (array && (array.rowKey === undefined || rows.some((row) => row.key === array.rowKey))) {
    return (
      <ArrayTable array={array} rows={rows} displayMode={displayMode} fetchFull={fetchFull}
        copyPath={copyPath} breadcrumb={breadcrumb} fill={fill} onClose={() => setArray(null)} />
    );
  }

  const content = (
    <>
      {breadcrumb}
      <div style={{ ...s.toolbar, minHeight: 32, padding: '2px 8px', flexWrap: 'wrap' }}>
        {(['Table', 'Tree', 'JSON'] as const).map((name) => (
          <button key={name} aria-pressed={view === name}
            style={{ ...s.viewButton, height: 28, ...(name === view ? s.viewButtonActive : {}) }}
            onClick={() => onView(name)}>{name}</button>
        ))}
        <span style={{ flex: 1 }} />
        {selected.length > 0 && <CopySelected rows={selected} layout={layout} mode={displayMode} fetchFull={fetchFull} />}
        {browser && view === 'Table' && (
          <button className="btn" disabled={!!browser.pasteBlocked} title={browser.pasteBlocked ?? undefined}
            onClick={() => browser.onPasteDocuments()}>Paste documents…</button>
        )}
        {view === 'Table' && <ColumnChooser layout={layout} filters={[
          ...filters, ...Object.keys(browser?.columnFilters ?? {}),
        ]} />}
      </div>
      {view !== 'Table' ? (
        <PageInspector view={view} rows={rows} mode={displayMode} fetchFull={fetchFull} query={!fill} />
      ) : (
    <div ref={scroll} data-select-all="rows" data-testid={browser ? undefined : 'query-documents-table-wrap'}
      style={fill ? s.tableWrap : { ...s.tableWrap, maxHeight: 300, border: '1px solid var(--color-border)' }}>
      {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)}
        items={tableMenuItems(menu, {
          layout, mode: displayMode, fetchFull, filter: browser?.onCellFilter, editing, copyPath,
          openArray: hasArray(rows, menu.column.path) ? setArray : undefined,
        })} />}
      <table
        data-testid={browser ? 'collection-documents-table' : 'query-documents-table'}
        style={{
          ...s.table,
          width: `max(100%, ${ROW_NUMBER_WIDTH + columns.reduce((total, column) => total + widthOf(column.label), 0)}px)`,
        }}
      >
        <colgroup>
          <col style={{ width: ROW_NUMBER_WIDTH }} />
          {columns.map(({ label: column }) => (
            <col key={column} style={{ width: widthOf(column) }} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th style={pinned.size ? { ...s.th, left: 0, zIndex: 3 } : s.th}>
              <div style={s.columnTitle}>
                <SelectionCheckbox
                  ariaLabel="Select all documents on this page"
                  checked={allRowsSelected}
                  indeterminate={selectedRowKeys.size > 0 && !allRowsSelected}
                  disabled={selectionDisabled || rows.length === 0}
                  onChange={onToggleAllRows}
                />
                <span>#</span>
              </div>
            </th>
            {columns.map((item) => {
              const column = item.label;
              const sortable = browser && simplePath(item.path);
              const indicator = sortable ? browser.sortIndicators.get(column) : undefined;
              return (
              <th
                onContextMenu={(event) => {
                  if (event.target instanceof HTMLInputElement) return;
                  event.preventDefault();
                  setMenu({ x: event.clientX, y: event.clientY, column: item });
                }}
                key={column}
                className="collection-column-header"
                data-dragging={draggedColumn === column ? 'true' : 'false'}
                style={pinned.has(column) ? { ...s.th, left: pinned.get(column), zIndex: 3 } : s.th}
                data-pinned={pinned.has(column) || undefined}
                aria-sort={indicator?.direction === 1
                  ? 'ascending'
                  : indicator?.direction === -1
                    ? 'descending'
                    : undefined}
                onDragOver={(event) => {
                  if (event.dataTransfer.types.includes(COLUMN_DRAG_MIME)) {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                  }
                }}
                onDrop={(event) => {
                  if (!event.dataTransfer.types.includes(COLUMN_DRAG_MIME)) return;
                  event.preventDefault();
                  const source = event.dataTransfer.getData(COLUMN_DRAG_MIME);
                  if (source) layout.move(source, column);
                  setDraggedColumn(null);
                }}
              >
                <div style={{ ...s.columnTitle, opacity: draggedColumn === column ? 0.55 : 1 }}>
                  {sortable ? <span
                    role="button"
                    tabIndex={0}
                    data-sort-column={column}
                    style={s.columnSortControl}
                    aria-label={columnSortLabel(column, indicator)}
                    title={`${column} — click to sort`}
                    onClick={() => browser?.onSortColumn(column)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return;
                      event.preventDefault();
                      event.stopPropagation();
                      browser?.onSortColumn(column);
                    }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{column}</span>
                    {indicator && (
                      <span style={s.sortBadge} aria-hidden="true">
                        <ColumnSortIcon direction={indicator!.direction} />
                        <span style={s.sortPriority}>{indicator!.priority}</span>
                      </span>
                    )}
                  </span> : (
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }} title={column}>{column}</span>
                  )}
                  <button
                    type="button"
                    className="collection-column-drag-handle"
                    data-column-drag-handle={column}
                    draggable
                    aria-label={`Drag to reorder ${column} column`}
                    title={`Drag to reorder ${column} column`}
                    onDragStart={(event) => {
                      setDraggedColumn(column);
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData(COLUMN_DRAG_MIME, column);
                      event.dataTransfer.setData('text/plain', column);
                    }}
                    onDragEnd={() => setDraggedColumn(null)}
                  >
                    <ColumnDragGripIcon />
                  </button>
                  <span
                    aria-label={`Resize ${column} column`}
                    role="separator"
                    style={s.resizeHandle}
                    onPointerDown={(event) => beginColumnResize(event, column)}
                  />
                </div>
                {sortable && <ColumnFilterInput
                  connectionId={browser.connectionId}
                  database={browser.database}
                  collection={browser.collection}
                  column={column}
                  value={Object.hasOwn(browser.columnFilters, column) ? browser.columnFilters[column]! : ''}
                  error={Object.hasOwn(browser.columnFilterErrors, column) ? browser.columnFilterErrors[column] : undefined}
                  onChange={changeColumnFilter}
                  onApply={applyFilters}
                />}
              </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && !loading ? (
            <tr>
              <td colSpan={columns.length + 1} style={s.emptyTableCell}>
                <div>{browser ? 'No documents found' : 'No documents on this page'}</div>
                {browser?.onClearFilters && (
                  <button type="button" className="btn" style={{ marginTop: 10 }} onClick={browser.onClearFilters}>
                    Clear all filters
                  </button>
                )}
              </td>
            </tr>
          ) : (<>
            {spacer(first)}
            {shown.map((row) => (
            <DocumentTableRow
              key={row.key}
              row={row}
              columns={columns}
              onMenu={setMenu}
              onCopy={browser && selected.length > 0 ? undefined : copy}
              displayMode={displayMode}
              open={openRowKey === row.key}
              selected={selectedRowKeys.has(row.key)}
              selectionDisabled={selectionDisabled}
              onOpen={openRow}
              onToggle={toggleRow}
              onEdit={editing && editCell}
              pinned={pinned}
            />
          ))}
            {spacer(rows.length - first - shown.length)}
          </>)}
        </tbody>
      </table>
    </div>
      )}
    </>
  );
  if (!browser) return content;

  const acceptsClipboard = (target: EventTarget) => view === 'Table' && target instanceof HTMLElement &&
    !target.closest(TEXT_FIELDS) &&
    !document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]');

  return (
    <div ref={(region) => (region ? allowPaste(region) : undefined)} tabIndex={0} role="region" aria-label="Documents table" data-select-all="rows" style={s.container}
      onClickCapture={(event) => {
        // Mouse selection should leave the table ready for keyboard shortcuts.
        if (event.detail && event.target instanceof HTMLInputElement && event.target.type === 'checkbox' &&
          event.currentTarget.contains(event.target)) {
          event.currentTarget.focus({ preventScroll: true });
        }
      }}
      onPaste={(event) => {
        if (!acceptsClipboard(event.target)) return;
        event.preventDefault();
        clearTimeout(pasting.current);
        browser.onPasteDocuments(event.clipboardData.getData('text/plain'));
      }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey ||
          !acceptsClipboard(event.target)) return;
        const key = event.key.toLowerCase();
        if (key === 'c' && selected.length && !window.getSelection()?.toString()) {
          event.preventDefault();
          void copyRows(selected, fetchFull, layout.visible, displayMode, 'JSON');
        } else if (key === 'v' && !event.repeat) {
          clearTimeout(opening.current);
          // Prefer the paste event: reading the clipboard makes WebKit ask first.
          clearTimeout(pasting.current);
          pasting.current = setTimeout(() => browser.onPasteDocuments(), 200);
        }
      }}>
      {content}
    </div>
  );
}

/** The elements of an array as rows. Nested arrays open the same way. */
function ArrayTable({ array, rows, displayMode, fetchFull, copyPath, breadcrumb, fill, onClose }: {
  array: OpenedArray;
  rows: DocumentRow[];
  displayMode: BsonDisplayMode;
  fetchFull: FetchDocument;
  copyPath: (path: string[]) => string;
  breadcrumb?: React.ReactNode;
  fill: boolean;
  onClose: () => void;
}) {
  const elements = useMemo(() => arrayRows(rows, array), [rows, array]);
  const names = useMemo(() => arrayColumns(elements), [elements]);
  const [view, setView] = useState<PageView>('Table');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const label = copyPath(array.path);
  const parent = rows.find((row) => row.key === array.rowKey);
  const toggle = (row: DocumentRow) => {
    const next = new Set(selected);
    if (!next.delete(row.key)) next.add(row.key);
    setSelected(next);
  };
  return (
    <DocumentsTable
      columns={names}
      rows={elements}
      loading={false}
      fill={fill}
      displayMode={displayMode}
      openRowKey={null}
      selectedRowKeys={selected}
      selectionDisabled={false}
      onOpenRow={() => undefined}
      onToggleRow={toggle}
      onToggleAllRows={() => setSelected(new Set(selected.size === elements.length ? [] : elements.map(({ key }) => key)))}
      fetchFull={fetchFull}
      view={view}
      onView={setView}
      copyPath={(path) => {
        if (path[0] === PARENT_ID_COLUMN) return '_id';
        const element = path[0] === ELEMENT_COLUMN && !elements.some((row) => Object.keys(row.value!).some(
          (name) => name !== ELEMENT_COLUMN && name !== PARENT_ID_COLUMN,
        ));
        return element ? label : `${label}.${fieldPath(path)}`;
      }}
      breadcrumb={(
        <>
          {breadcrumb}
          <div role="navigation" aria-label="Opened array" style={{ ...s.toolbar, minHeight: 30, padding: '2px 8px' }}>
            <button type="button" className="btn btn-quiet" onClick={onClose}>← Back</button>
            <span style={{ fontFamily: 'var(--font-mono)' }}>{label}</span>
            <span style={{ color: 'var(--color-text-muted)' }}>
              {parent ? `of row ${parent.absoluteIndex + 1}` : 'of every document on this page'} · {elements.length} {elements.length === 1 ? 'element' : 'elements'}
            </span>
          </div>
        </>
      )}
    />
  );
}
