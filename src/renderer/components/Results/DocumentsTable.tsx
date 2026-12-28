import { memo, useCallback, useMemo, useEffect, useRef, useState } from 'react';
import type { BsonDisplayMode } from '../../../shared/ejson/index.js';
import type { ColumnSortDirection } from '../../collection-column-sort.js';
import { BsonTableCell } from '../Common/BsonTableCell.js';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ContextMenu } from '../Common/ContextMenu.js';
import { tableField, type ResultColumn } from './result-columns.js';
import { filteredFields, simplePath } from './document-query.js';
import { useTableLayout } from './useTableLayout.js';
import type { FetchDocument } from './table-clipboard.js';
import { ColumnChooser, CopySelected, copyCell, tableMenuItems, type CellFilter, type TableMenu } from './TableActions.js';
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
}: {
  row: DocumentRow;
  columns: ResultColumn[];
  onMenu: (menu: TableMenu) => void;
  onCopy: (row: DocumentRow, column: ResultColumn) => void;
  displayMode: BsonDisplayMode;
  open: boolean;
  selected: boolean;
  selectionDisabled: boolean;
  onOpen: (row: DocumentRow) => void;
  onToggle: (row: DocumentRow) => void;
}) {
  return (
    <tr
      className="documents-row"
      aria-selected={selected}
      style={{
        ...s.row, height: 27,
        ...(open ? s.selectedRow : {}),
        ...(selected ? s.bulkSelectedRow : {}),
      }}
      onClick={() => onOpen(row)}
    >
      <td style={{ ...s.td, ...s.rowNumber, width: ROW_NUMBER_WIDTH }}>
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
        <td key={column.label} style={{ ...s.td, userSelect: 'text' }} tabIndex={-1}
          data-field-path={column.label}
          onContextMenu={(event) => {
            event.preventDefault();
            event.currentTarget.focus({ preventScroll: true });
            onMenu({ row, column, x: event.clientX, y: event.clientY });
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c' && !window.getSelection()?.toString()) {
              event.preventDefault();
              onCopy(row, column);
            }
          }}>
          <BsonTableCell field={tableField(row.value, column.path)} mode={displayMode} />
        </td>
      ))}
    </tr>
  );
});

/** One page of documents with sortable, filterable, resizable and reorderable columns. */
export function DocumentsTable({
  browser, columns: names, rows, loading, displayMode, openRowKey, selectedRowKeys,
  selectionDisabled, onOpenRow, onToggleRow, onToggleAllRows, fetchFull, view, onView,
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
}) {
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
  const allRowsSelected = rows.length > 0 && rows.every((row) => selectedRowKeys.has(row.key));

  // Rows and filter inputs are memoized; give them handlers whose identity never changes.
  const handlers = useRef({ onOpenRow, onToggleRow, browser, fetchFull, displayMode });
  useEffect(() => {
    handlers.current = { onOpenRow, onToggleRow, browser, fetchFull, displayMode };
  });
  const openRow = useCallback((row: DocumentRow) => handlers.current.onOpenRow(row), []);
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

  return (
    <>
      <div style={{ ...s.toolbar, minHeight: 32, padding: '2px 8px', flexWrap: 'wrap' }}>
        {(['Table', 'Tree', 'JSON'] as const).map((name) => (
          <button key={name} aria-pressed={view === name}
            style={{ ...s.viewButton, height: 28, ...(name === view ? s.viewButtonActive : {}) }}
            onClick={() => onView(name)}>{name}</button>
        ))}
        <span style={{ flex: 1 }} />
        {selected.length > 0 && <CopySelected rows={selected} layout={layout} mode={displayMode} fetchFull={fetchFull} />}
        {view === 'Table' && <ColumnChooser layout={layout} filters={[
          ...filters, ...Object.keys(browser?.columnFilters ?? {}),
        ]} />}
      </div>
      {view !== 'Table' ? (
        <PageInspector view={view} rows={rows} mode={displayMode} fetchFull={fetchFull} query={!browser} />
      ) : (
    <div ref={scroll} data-testid={browser ? undefined : 'query-documents-table-wrap'}
      style={browser ? s.tableWrap : { ...s.tableWrap, maxHeight: 300, border: '1px solid var(--color-border)' }}>
      {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)}
        items={tableMenuItems(menu, layout, displayMode, fetchFull, browser?.onCellFilter)} />}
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
            <th style={s.th}>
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
                style={s.th}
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
              onCopy={copy}
              displayMode={displayMode}
              open={openRowKey === row.key}
              selected={selectedRowKeys.has(row.key)}
              selectionDisabled={selectionDisabled}
              onOpen={openRow}
              onToggle={toggleRow}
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
}
