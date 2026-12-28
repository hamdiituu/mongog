import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { BsonDisplayMode } from '../../../shared/ejson/index.js';
import type { ColumnSortDirection } from '../../collection-column-sort.js';
import { BsonTableCell, resolveBsonTableField } from '../Common/BsonTableCell.js';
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
  return widths[column] ?? (column === '_id' ? 220 : 180);
}

/**
 * Memoized because every cell serializes and highlights its BSON value: without
 * it, each keystroke in a filter or each pixel of a column resize would redo
 * that work for the whole page.
 */
const DocumentTableRow = memo(function DocumentTableRow({
  row,
  columns,
  columnWidths,
  displayMode,
  open,
  selected,
  selectionDisabled,
  onOpen,
  onToggle,
}: {
  row: DocumentRow;
  columns: string[];
  columnWidths: Record<string, number>;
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
        ...s.row,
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
      {columns.map((column) => (
        <td key={column} style={{ ...s.td, width: columnWidthOf(columnWidths, column) }}>
          <BsonTableCell field={resolveBsonTableField(row.value, column)} mode={displayMode} />
        </td>
      ))}
    </tr>
  );
});

/** One page of documents with sortable, filterable, resizable and reorderable columns. */
export function DocumentsTable({
  connectionId,
  database,
  collection,
  columns,
  rows,
  loading,
  displayMode,
  openRowKey,
  selectedRowKeys,
  selectionDisabled,
  sortIndicators,
  columnFilters,
  columnFilterErrors,
  onOpenRow,
  onToggleRow,
  onToggleAllRows,
  onSortColumn,
  onMoveColumn,
  onColumnFilterChange,
  onApplyFilters,
  onClearFilters,
}: {
  connectionId: string;
  database: string;
  collection: string;
  columns: string[];
  rows: DocumentRow[];
  loading: boolean;
  displayMode: BsonDisplayMode;
  /** Row shown in the document panel. */
  openRowKey: string | null;
  /** Rows ticked for bulk edit or delete. */
  selectedRowKeys: Set<string>;
  selectionDisabled: boolean;
  sortIndicators: Map<string, { direction: ColumnSortDirection; priority: number }>;
  columnFilters: Record<string, string>;
  columnFilterErrors: Record<string, string>;
  onOpenRow: (row: DocumentRow) => void;
  onToggleRow: (row: DocumentRow) => void;
  onToggleAllRows: () => void;
  onSortColumn: (column: string) => void;
  onMoveColumn: (source: string, target: string) => void;
  onColumnFilterChange: (column: string, value: string) => void;
  onApplyFilters: () => void;
  /** Set when a filter may be what hides the documents. */
  onClearFilters?: () => void;
}) {
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});
  const [draggedColumn, setDraggedColumn] = useState<string | null>(null);
  const widthOf = (column: string) => columnWidthOf(columnWidths, column);
  const allRowsSelected = rows.length > 0 && rows.every((row) => selectedRowKeys.has(row.key));

  // Rows and filter inputs are memoized; give them handlers whose identity never changes.
  const handlers = useRef({ onOpenRow, onToggleRow, onColumnFilterChange, onApplyFilters });
  useEffect(() => {
    handlers.current = { onOpenRow, onToggleRow, onColumnFilterChange, onApplyFilters };
  });
  const openRow = useCallback((row: DocumentRow) => handlers.current.onOpenRow(row), []);
  const toggleRow = useCallback((row: DocumentRow) => handlers.current.onToggleRow(row), []);
  const changeColumnFilter = useCallback(
    (column: string, value: string) => handlers.current.onColumnFilterChange(column, value),
    [],
  );
  const applyFilters = useCallback(() => handlers.current.onApplyFilters(), []);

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
    <div style={s.tableWrap}>
      <table
        data-testid="collection-documents-table"
        style={{
          ...s.table,
          width: `max(100%, ${ROW_NUMBER_WIDTH + columns.reduce((total, column) => total + widthOf(column), 0)}px)`,
        }}
      >
        <colgroup>
          <col style={{ width: ROW_NUMBER_WIDTH }} />
          {columns.map((column) => (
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
            {columns.map((column) => (
              <th
                key={column}
                className="collection-column-header"
                data-dragging={draggedColumn === column ? 'true' : 'false'}
                style={s.th}
                aria-sort={sortIndicators.get(column)?.direction === 1
                  ? 'ascending'
                  : sortIndicators.get(column)?.direction === -1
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
                  if (source) onMoveColumn(source, column);
                  setDraggedColumn(null);
                }}
              >
                <div style={{ ...s.columnTitle, opacity: draggedColumn === column ? 0.55 : 1 }}>
                  <span
                    role="button"
                    tabIndex={0}
                    data-sort-column={column}
                    style={s.columnSortControl}
                    aria-label={columnSortLabel(column, sortIndicators.get(column))}
                    title={`${column} — click to sort`}
                    onClick={() => onSortColumn(column)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return;
                      event.preventDefault();
                      event.stopPropagation();
                      onSortColumn(column);
                    }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{column}</span>
                    {sortIndicators.get(column) && (
                      <span style={s.sortBadge} aria-hidden="true">
                        <ColumnSortIcon direction={sortIndicators.get(column)!.direction} />
                        <span style={s.sortPriority}>{sortIndicators.get(column)!.priority}</span>
                      </span>
                    )}
                  </span>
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
                <ColumnFilterInput
                  connectionId={connectionId}
                  database={database}
                  collection={collection}
                  column={column}
                  value={columnFilters[column] ?? ''}
                  error={columnFilterErrors[column]}
                  onChange={changeColumnFilter}
                  onApply={applyFilters}
                />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && !loading ? (
            <tr>
              <td colSpan={columns.length + 1} style={s.emptyTableCell}>
                <div>No documents found</div>
                {onClearFilters && (
                  <button type="button" className="btn" style={{ marginTop: 10 }} onClick={onClearFilters}>
                    Clear all filters
                  </button>
                )}
              </td>
            </tr>
          ) : rows.map((row) => (
            <DocumentTableRow
              key={row.key}
              row={row}
              columns={columns}
              columnWidths={columnWidths}
              displayMode={displayMode}
              open={openRowKey === row.key}
              selected={selectedRowKeys.has(row.key)}
              selectionDisabled={selectionDisabled}
              onOpen={openRow}
              onToggle={toggleRow}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}
