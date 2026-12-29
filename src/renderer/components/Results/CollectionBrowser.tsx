import { useEffect, useMemo, useState } from 'react';
import {
  parseDocumentArrayExpression,
  parseValueExpression,
} from '../../../features/script-analysis/index.js';
import type {
  CollectionBulkDeleteResult,
  CollectionPasteInput,
  CollectionBulkUpdateInput,
  CollectionBulkUpdateResult,
  DocumentCriteriaText,
  ExportFormat,
  ExportScope,
  WorkspaceTab,
} from '../../../shared/domain/index.js';
import { bulkFieldPathError } from '../../../shared/collection-update.js';
import { renderBson } from '../../../shared/ejson/index.js';
import { useConnectionStore } from '../../stores/connections.js';
import { useSchemaCache } from '../../stores/schema-cache.js';
import { useWorkspaceStore } from '../../stores/workspace.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useExportJobsStore } from '../../stores/exports.js';
import { useDataTransferStore } from '../../stores/data-transfer.js';
import {
  collectionDocumentsOwnerId,
  collectionPageSizeOptions,
  emptyDocumentCriteriaState,
  extractCollectionColumns,
  reconcileCollectionColumns,
  sqlQueryTemplate,
} from '../../collection-workspace.js';
import { columnFilterHelpText, reorderColumns } from '../../collection-column-filter.js';
import { cycleColumnSort, readColumnSortIndicators } from '../../collection-column-sort.js';
import {
  immutableDocumentIdError,
  prepareDocumentMutation,
  type PreparedDocumentMutation,
} from '../../document-mutation.js';
import type { CriteriaKind } from '../../monaco/object-expression-models.js';
import { ContextMenu } from '../Common/ContextMenu.js';
import { Chevron } from '../Common/Icon.js';
import { LoadingOverlay } from '../Common/LoadingOverlay.js';
import { ExportDialog } from '../Export/ExportDialog.js';
import { SavedActions } from '../Saved/SavedActions.js';
import { ToolbarButton } from './CollectionViewParts.js';
import { ColumnFilterHelp } from './ColumnFilterHelp.js';
import { CriteriaPanel } from './CriteriaPanel.js';
import { BulkEditorPanel, DocumentEditorPanel } from './DocumentEditors.js';
import { DocumentsStatusBar } from './DocumentsStatusBar.js';
import { PasteDialog } from './PasteDialog.js';
import { parsePaste } from './parse-paste.js';
import { DocumentsTable } from './DocumentsTable.js';
import { documentsQuery, mergeCellFilter } from './document-query.js';
import type { PageView } from './PageInspector.js';
import type { CellFilter } from './TableActions.js';
import { s } from './collection-view-styles.js';
import { pageNumberOf, skipForPageNumber, totalPagesOf } from './document-paging.js';
import {
  EMPTY_FILTER,
  alignBulkReplacementDocuments,
  bulkDeleteSummary,
  bulkUpdateSummary,
  createDocumentRow,
  documentRowId,
  errorMessage,
  isDocumentValue,
  isExpiredPageError,
  parseDocumentArrayJson,
  renderDocumentEnvelope,
  sameColumnOrder,
  sameCriteria,
  validateCriteria,
  type BulkEditorState,
  type BulkFailureState,
  type DocumentRow,
  type EditorMode,
} from './document-rows.js';
import { CellEditor } from './CellEditor.js';
import { duplicateSource } from './cell-edit.js';
import { useCellEditing } from './useCellEditing.js';
import { useColumnFilters } from './useColumnFilters.js';
import { useDocumentPanelResize } from './useDocumentPanelResize.js';
import { useDocumentsPage } from './useDocumentsPage.js';
import { useTotalCount } from './useTotalCount.js';
import { confirmAction } from '../../confirm-action.js';

const NO_CRITERIA_ERRORS: Record<CriteriaKind, string | null> = { filter: null, sort: null, projection: null };

/**
 * The Documents view of a collection tab. It owns the selection, the document
 * editors and the write operations; paging, column filters, total count and
 * panel resizing live in their hooks, and the markup in the sibling components.
 */
export function CollectionBrowser({ tab }: { tab: WorkspaceTab }) {
  const profiles = useConnectionStore((state) => state.profiles);
  const connected = useConnectionStore((state) => state.connected);
  const runtimeEpochs = useConnectionStore((state) => state.runtimeEpochs);
  const connect = useConnectionStore((state) => state.connect);
  const updateTab = useWorkspaceStore((state) => state.updateTab);
  const displayMode = useSettingsStore((state) => state.settings.ejson.defaultMode);
  const configuredPageSize = useSettingsStore((state) => state.settings.execution.pageSize);
  const tableColumnOrder = useSettingsStore((state) => state.settings.table.columnOrder);
  const connectionId = tab.connectionId ?? '';
  const database = tab.database ?? 'admin';
  const collection = tab.collection ?? '';
  const profile = profiles.find((item) => item.id === connectionId);
  const readOnly = profile?.readOnly ?? true;
  const isConnected = !!connected[connectionId];
  const documentsState = tab.documentsState ?? emptyDocumentCriteriaState();
  const draft = documentsState.draft;
  const criteria = documentsState.applied;
  const pageSizeOverride = tab.documentsPageSizeOverride;
  const effectivePageSize = pageSizeOverride ?? configuredPageSize;
  const pageSizeOptions = useMemo(
    () => collectionPageSizeOptions(configuredPageSize),
    [configuredPageSize],
  );
  const criteriaOpen = tab.documentsCriteriaOpen ?? true;
  const savedItemDirty = tab.savedItemId ? { dirty: true } : {};

  // --- Feedback -------------------------------------------------------------
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [bulkFailure, setBulkFailure] = useState<BulkFailureState | null>(null);

  // --- Selection and editors ------------------------------------------------
  const [selected, setSelected] = useState<DocumentRow | null>(null);
  const [selectedRowKeys, setSelectedRowKeys] = useState<Set<string>>(() => new Set());
  const [bulkEditor, setBulkEditor] = useState<BulkEditorState | null>(null);
  const [editorMode, setEditorMode] = useState<EditorMode>('view');
  const [editorText, setEditorText] = useState('');
  const [editorValidationError, setEditorValidationError] = useState<string | null>(null);
  const [editorBusy, setEditorBusy] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [help, setHelp] = useState({ open: false, examplesOpen: false });
  const [view, setView] = useState<PageView>('Table');

  const closeDocumentEditor = () => {
    setSelected(null);
    setEditorText('');
    setEditorMode('view');
  };

  // --- Paging ---------------------------------------------------------------
  const {
    rows,
    cursorId,
    cursorPageSize,
    pageSkip,
    hasMore,
    fetchState,
    loading,
    loadPage,
    reloadCurrentPage,
    refreshRow,
    fetchPage,
    restartWithPageSize,
    cancelFetch,
    fetchFullEnvelope,
  } = useDocumentsPage({
    connectionId,
    database,
    collection,
    ownerId: collectionDocumentsOwnerId(tab.id),
    criteria,
    isConnected,
    runtimeEpoch: runtimeEpochs[connectionId] ?? 0,
    pageSize: effectivePageSize,
    setError,
    setNotice,
    onPageApplied: (nextRows, preserveDocumentIds) => {
      closeDocumentEditor();
      setBulkEditor(null);
      setSelectedRowKeys(new Set(preserveDocumentIds
        ? nextRows
          .filter((row) => {
            const id = documentRowId(row);
            return id !== null && preserveDocumentIds.has(id);
          })
          .map((row) => row.key)
        : []));
    },
    onRuntimeRestart: () => {
      setSelectedRowKeys(new Set());
      setBulkEditor(null);
      setBulkFailure(null);
      setError(null);
      setNotice(isConnected ? 'Connection restarted after query cancellation. Refresh to open a new cursor.' : null);
    },
  });
  const { resetCount, totalCount, countLoading, countError, calculateTotalCount } = useTotalCount({
    connectionId,
    database,
    collection,
    filter: criteria.filter,
  });
  useEffect(() => useConnectionStore.subscribe((state, previous) => {
    const change = state.documentsChanged;
    if (!change || change === previous.documentsChanged || change.connectionId !== connectionId
      || change.database !== database || !change.collections.has(collection)) return;
    resetCount();
    void loadPage();
  }), [connectionId, database, collection, loadPage, resetCount]);
  const pageNumber = pageNumberOf(pageSkip, cursorPageSize);
  const totalPages = totalPagesOf(totalCount, cursorPageSize);
  const busy = loading || editorBusy;
  const projectionActive = criteria.projection.length > 0;
  const selectedRows = useMemo(
    () => rows.filter((row) => selectedRowKeys.has(row.key)),
    [rows, selectedRowKeys],
  );
  const canWriteSelection = !readOnly && isConnected && !projectionActive && selectedRows.length > 0;
  const canEditSelection = !readOnly && !!selected && !projectionActive;
  const documentPanelOpen = !!bulkEditor || !!selected || editorMode === 'new';

  useEffect(() => {
    if (selected && editorMode === 'view') {
      setEditorText(renderDocumentEnvelope(selected.envelope, displayMode));
    }
  }, [displayMode, editorMode, selected]);

  // --- Criteria and columns ---------------------------------------------------
  const [criteriaErrors, setCriteriaErrors] = useState(NO_CRITERIA_ERRORS);
  const setDraftCriteria = (partial: Partial<DocumentCriteriaText>) => {
    updateTab(tab.id, {
      documentsState: { ...documentsState, draft: { ...draft, ...partial } },
      ...savedItemDirty,
    });
  };
  const {
    columnFilters,
    columnFilterErrors,
    updateColumnFilter,
    validateColumnFilters,
    clearColumnFilters,
  } = useColumnFilters(draft.filter, (filter) => {
    setDraftCriteria({ filter });
    setCriteriaErrors((current) => ({ ...current, filter: null }));
  });

  const sortIndicators = useMemo(() => {
    try {
      return readColumnSortIndicators(criteria.sort);
    } catch {
      return [];
    }
  }, [criteria.sort]);
  const sortIndicatorByColumn = useMemo(() => new Map(
    sortIndicators.map((indicator) => [indicator.column, indicator] as const),
  ), [sortIndicators]);
  const requiredSortColumns = useMemo(
    () => sortIndicators
      .map((indicator) => indicator.column)
      .filter((column) => !column.includes('.')),
    [sortIndicators],
  );
  const discoveredColumns = useMemo(
    () => extractCollectionColumns(
      rows.map((row) => row.value).filter(isDocumentValue),
      tableColumnOrder,
      requiredSortColumns,
    ),
    [requiredSortColumns, rows, tableColumnOrder],
  );
  // A fresh [] every render would re-run the column memo and sync effect on every render.
  const columnOrder = useMemo(() => tab.documentsColumnOrder ?? [], [tab.documentsColumnOrder]);
  const columnsManuallyReordered = tab.documentsColumnOrderManual ?? false;
  const columns = useMemo(
    () => reconcileCollectionColumns(columnOrder, discoveredColumns, columnsManuallyReordered),
    [columnOrder, columnsManuallyReordered, discoveredColumns],
  );

  useEffect(() => {
    if (sameColumnOrder(columnOrder, columns)) return;
    updateTab(tab.id, { documentsColumnOrder: columns });
  }, [columnOrder, columns, tab.id, updateTab]);

  const normalizedDraft = {
    filter: draft.filter.trim() || EMPTY_FILTER,
    sort: draft.sort.trim(),
    projection: draft.projection.trim(),
  };
  const unappliedCriteria = !sameCriteria(criteria, normalizedDraft);
  const invalidCriteria = Object.values(criteriaErrors).some(Boolean) ||
    Object.keys(columnFilterErrors).length > 0;
  const criteriaCount = [
    criteria.filter.trim() !== EMPTY_FILTER,
    criteria.sort.length > 0,
    criteria.projection.length > 0,
  ].filter(Boolean).length;
  const criteriaSummary = `Criteria · ${criteriaCount}${
    unappliedCriteria ? ' · edited' : ''
  }${invalidCriteria ? ' · invalid' : ''}`;
  const firstColumnError = Object.entries(columnFilterErrors)[0];
  const criteriaError = firstColumnError
    ? `${firstColumnError[0]}: ${firstColumnError[1]}`
    : Object.values(criteriaErrors).find(Boolean) ?? null;

  const setAppliedCriteria = (next: DocumentCriteriaText) => {
    updateTab(tab.id, {
      documentsState: { draft: { ...next }, applied: { ...next } },
      ...savedItemDirty,
    });
  };

  const applyCriteria = () => {
    if (bulkEditor || !validateColumnFilters()) return;
    const errors = validateCriteria(normalizedDraft);
    setCriteriaErrors(errors);
    if (Object.values(errors).some(Boolean)) return;
    setAppliedCriteria(normalizedDraft);
  };

  const clearCriteria = () => {
    if (bulkEditor) return;
    clearColumnFilters();
    setCriteriaErrors(NO_CRITERIA_ERRORS);
    setAppliedCriteria({ filter: EMPTY_FILTER, sort: '', projection: '' });
  };

  const handleCriteriaValidation = (kind: CriteriaKind, message: string | null) => {
    setCriteriaErrors((current) => current[kind] === message
      ? current
      : { ...current, [kind]: message });
  };

  const applyColumnSort = (column: string) => {
    if (bulkEditor) return;
    try {
      const next = cycleColumnSort(draft.sort, column);
      setCriteriaErrors((current) => ({ ...current, sort: null }));
      updateTab(tab.id, {
        documentsState: {
          draft: { ...draft, sort: next.source },
          // Header sorting is immediate, but must not apply pending Filter or Projection drafts.
          applied: { ...criteria, sort: next.source },
        },
        ...savedItemDirty,
      });
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setCriteriaErrors((current) => ({ ...current, sort: message }));
    }
  };

  /** Like header sorting: applied at once, without applying a pending draft. */
  const filterByCell: CellFilter = (path, operator, value) => {
    if (bulkEditor) return;
    try {
      const filter = mergeCellFilter(criteria.filter, path, operator, value);
      updateTab(tab.id, {
        documentsState: {
          draft: {
            ...draft,
            filter: normalizedDraft.filter === criteria.filter
              ? filter
              : mergeCellFilter(normalizedDraft.filter, path, operator, value),
          },
          applied: { ...criteria, filter },
        },
        ...savedItemDirty,
      });
      setCriteriaErrors((current) => ({ ...current, filter: null }));
    } catch (caught) {
      setCriteriaErrors((current) => ({ ...current, filter: errorMessage(caught) }));
    }
  };

  const moveColumn = (source: string, target: string) => {
    if (source === target) return;
    const order = columnOrder.length > 0 ? [...columnOrder] : [...columns];
    updateTab(tab.id, {
      documentsColumnOrder: reorderColumns(order, source, target),
      documentsColumnOrderManual: true,
    });
  };

  // --- Layout ---------------------------------------------------------------
  const panel = useDocumentPanelResize([
    selected?.key, editorMode, bulkEditor?.mode, criteriaOpen, help.open, help.examplesOpen,
    error, notice, bulkFailure?.summary, isConnected, readOnly,
  ].join('|'));

  // --- Navigation -----------------------------------------------------------
  const changePageSize = async (value: string) => {
    const nextOverride = value === 'default' ? undefined : Number(value);
    updateTab(tab.id, { documentsPageSizeOverride: nextOverride });
    closeDocumentEditor();
    setBulkFailure(null);
    await restartWithPageSize(nextOverride ?? configuredPageSize);
  };

  const goToPage = (requestedPage: number): boolean => {
    if (bulkEditor) return false;
    const skip = skipForPageNumber(requestedPage, cursorPageSize, totalPages);
    if (skip === null) {
      setError(totalPages === null
        ? 'Enter a page number of 1 or more.'
        : `Enter a page number between 1 and ${totalPages.toLocaleString()}.`);
      return false;
    }
    void loadPage({
      skip,
      pageSize: cursorPageSize,
      label: `Loading page ${requestedPage.toLocaleString()}…`,
      keepRowsOnError: true,
    });
    return true;
  };

  // --- Document selection and writes ------------------------------------------
  const selectRow = async (row: DocumentRow) => {
    if (bulkEditor) return;
    if (selected?.key === row.key) {
      setSelected(null);
      setEditorText('');
      setEditorMode('view');
      return;
    }
    setError(null);
    setEditorBusy(true);
    try {
      let envelope = row.envelope;
      if (envelope.truncated) {
        envelope = await fetchFullEnvelope(
          envelope,
          'The complete document is too large and is no longer retained. Refresh to try again.',
        );
      }
      const complete = createDocumentRow(envelope, row.absoluteIndex);
      setSelected(complete);
      setEditorText(renderDocumentEnvelope(envelope, displayMode));
      setEditorValidationError(null);
      setEditorMode('view');
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setEditorBusy(false);
    }
  };

  const toggleRowSelection = (row: DocumentRow) => {
    if (bulkEditor || busy) return;
    setBulkFailure(null);
    setSelectedRowKeys((current) => {
      const next = new Set(current);
      if (next.has(row.key)) next.delete(row.key);
      else next.add(row.key);
      return next;
    });
  };

  const toggleAllRows = () => {
    if (bulkEditor || busy) return;
    setBulkFailure(null);
    setSelectedRowKeys(selectedRows.length === rows.length ? new Set() : new Set(rows.map((row) => row.key)));
  };

  const loadCompleteSelectedRows = async (): Promise<DocumentRow[]> => {
    const completeRows: DocumentRow[] = [];
    for (const row of selectedRows) {
      let envelope = row.envelope;
      if (envelope.truncated) {
        envelope = await fetchFullEnvelope(
          envelope,
          'A selected document is too large and its full value is unavailable. Refresh or select fewer documents.',
        );
      }
      const complete = createDocumentRow(envelope, row.absoluteIndex);
      if (!complete.value) throw new Error(`Document ${row.absoluteIndex + 1} could not be decoded.`);
      completeRows.push({ ...complete, key: row.key });
    }
    return completeRows;
  };

  const openBulkEditor = async (fieldPath?: string) => {
    if (selectedRows.length === 0 || readOnly || projectionActive || !isConnected || busy) return;
    setEditorBusy(true);
    setError(null);
    setNotice(null);
    setBulkFailure(null);
    try {
      const completeRows = await loadCompleteSelectedRows();
      const editableDocuments = completeRows.map((row) => row.value!);
      setSelected(null);
      setEditorText('');
      setEditorMode('view');
      setBulkEditor({
        originals: completeRows,
        mode: 'field',
        fieldPath: fieldPath ?? columns.find((column) => column !== '_id') ?? '',
        fieldOperation: 'set',
        fieldValueText: 'null',
        fullDocumentsText: renderBson(editableDocuments, displayMode, true, 'editable'),
        validationError: null,
      });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setEditorBusy(false);
    }
  };

  const saveBulkUpdate = async () => {
    if (!bulkEditor || readOnly || projectionActive || !isConnected || editorBusy) return;
    let change: CollectionBulkUpdateInput['change'];
    try {
      if (bulkEditor.mode === 'field') {
        const path = bulkEditor.fieldPath.trim();
        const pathError = bulkFieldPathError(path);
        if (pathError) throw new Error(pathError);
        change = bulkEditor.fieldOperation === 'set'
          ? {
            kind: 'field',
            path,
            operation: 'set',
            valueEjson: parseValueExpression(bulkEditor.fieldValueText, 'Field value').json,
          }
          : { kind: 'field', path, operation: 'unset' };
      } else {
        const parsed = parseDocumentArrayExpression(bulkEditor.fullDocumentsText, 'Documents');
        const edited = parseDocumentArrayJson(parsed.json);
        const ordered = alignBulkReplacementDocuments(bulkEditor.originals, edited);
        change = {
          kind: 'replace',
          documentsEjson: ordered.map((document) => renderBson(document, 'canonical', true)),
        };
      }
    } catch (caught) {
      const message = errorMessage(caught);
      setBulkEditor((current) => current ? { ...current, validationError: message } : current);
      setError(message);
      return;
    }

    const operationSummary = change.kind === 'field'
      ? `${change.operation === 'set' ? 'Set' : 'Remove'} field "${change.path}"`
      : 'Replace full documents';
    if (!await confirmAction(`${operationSummary} for ${bulkEditor.originals.length} selected document(s)?`)) return;

    setEditorBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await window.mongog.query.collectionBulkUpdate({
        connectionId,
        database,
        collection,
        originalDocumentsEjson: bulkEditor.originals.map((row) => row.envelope.ejson),
        change,
      });
      const failedItems = result.items.filter(
        (item): item is Extract<CollectionBulkUpdateResult['items'][number], { status: 'error' }> => (
          item.status === 'error'
        ),
      );
      const failedIds = new Set(failedItems.flatMap((item) => {
        const row = bulkEditor.originals[item.index];
        const id = row ? documentRowId(row) : null;
        return id ? [id] : [];
      }));
      if (result.matchedCount > 0) {
        useSchemaCache.getState().invalidate(connectionId, database, collection);
      }
      setBulkEditor(null);
      await reloadCurrentPage(failedIds);
      const summary = bulkUpdateSummary(result);
      setNotice(failedItems.length === 0 ? summary : null);
      setBulkFailure(failedItems.length > 0 ? {
        operation: 'update',
        summary,
        errors: failedItems.map((item) => ({
          rowNumber: (bulkEditor.originals[item.index]?.absoluteIndex ?? item.index) + 1,
          message: item.error.message,
        })),
      } : null);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setEditorBusy(false);
    }
  };

  const deleteSelectedDocuments = async () => {
    if (selectedRows.length === 0 || readOnly || projectionActive || !isConnected || busy || bulkEditor) return;
    setEditorBusy(true);
    setError(null);
    setNotice(null);
    setBulkFailure(null);
    try {
      const completeRows = await loadCompleteSelectedRows();
      const noun = completeRows.length === 1 ? 'document' : 'documents';
      const confirmed = await confirmAction(
        `Delete ${completeRows.length} selected ${noun} from ${database}.${collection}? This operation cannot be undone.`,
      );
      if (!confirmed) return;

      const result = await window.mongog.query.collectionBulkDelete({
        connectionId,
        database,
        collection,
        originalDocumentsEjson: completeRows.map((row) => row.envelope.ejson),
      });
      const failedItems = result.items.filter(
        (item): item is Extract<CollectionBulkDeleteResult['items'][number], { status: 'error' }> => (
          item.status === 'error'
        ),
      );
      const failedIds = new Set(failedItems.flatMap((item) => {
        const row = completeRows[item.index];
        const id = row ? documentRowId(row) : null;
        return id ? [id] : [];
      }));
      if (result.deletedCount > 0) {
        useSchemaCache.getState().invalidate(connectionId, database, collection);
      }
      await reloadCurrentPage(failedIds);
      const summary = bulkDeleteSummary(result);
      setNotice(failedItems.length === 0 ? summary : null);
      setBulkFailure(failedItems.length > 0 ? {
        operation: 'delete',
        summary,
        errors: failedItems.map((item) => ({
          rowNumber: (completeRows[item.index]?.absoluteIndex ?? item.index) + 1,
          message: item.error.message,
        })),
      } : null);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setEditorBusy(false);
    }
  };

  const openNewDocument = (source = '{\n  \n}') => {
    setSelected(null);
    setSelectedRowKeys(new Set());
    setBulkEditor(null);
    setBulkFailure(null);
    setEditorMode('new');
    setEditorText(source);
    setEditorValidationError(null);
    setError(null);
    setNotice(null);
  };

  const saveDocument = async () => {
    if (readOnly || editorMode === 'view' || editorValidationError) return;
    let preparedDocument: PreparedDocumentMutation;
    try {
      preparedDocument = prepareDocumentMutation(editorText, 'Document');
      if (editorMode === 'edit' && selected) {
        const immutableIdError = immutableDocumentIdError(selected.envelope.ejson, preparedDocument);
        if (immutableIdError) throw new Error(immutableIdError);
      }
    } catch (caught) {
      setEditorValidationError(errorMessage(caught));
      setError(errorMessage(caught));
      return;
    }
    setEditorBusy(true);
    setError(null);
    setNotice(null);
    try {
      let successMessage: string;
      if (editorMode === 'new') {
        await window.mongog.query.collectionInsert({
          connectionId,
          database,
          collection,
          documentEjson: preparedDocument.documentEjson,
        });
        successMessage = 'Document inserted.';
      } else {
        if (!selected) throw new Error('No document selected.');
        await window.mongog.query.collectionReplace({
          connectionId,
          database,
          collection,
          originalDocumentEjson: selected.envelope.ejson,
          documentEjson: preparedDocument.documentEjson,
        });
        successMessage = 'Document updated.';
      }
      useSchemaCache.getState().invalidate(connectionId, database, collection);
      await reloadCurrentPage();
      setNotice(successMessage);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setEditorBusy(false);
    }
  };

  const deleteDocument = async () => {
    if (readOnly || !selected) return;
    const confirmed = await confirmAction('Delete this document? This operation cannot be undone.');
    if (!confirmed) return;
    setEditorBusy(true);
    setError(null);
    setNotice(null);
    try {
      await window.mongog.query.collectionDelete({
        connectionId,
        database,
        collection,
        originalDocumentEjson: selected.envelope.ejson,
      });
      useSchemaCache.getState().invalidate(connectionId, database, collection);
      await reloadCurrentPage();
      setNotice('Document deleted.');
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setEditorBusy(false);
    }
  };


  const { editing, edit, closeEdit, write } = useCellEditing({
    namespace: { connectionId, database, collection },
    blocked: readOnly ? 'This connection is read-only.'
      : !isConnected ? 'Connect to change documents.'
        : projectionActive ? 'Clear the projection to change documents. It hides fields that must be checked first.'
          : bulkEditor || editorMode !== 'view' ? 'Save or cancel the open editor first.'
            : busy ? 'Wait for the current operation to finish.' : null,
    fetchFull: (envelope) => fetchFullEnvelope(
      envelope,
      'The complete document is too large and is no longer retained. Refresh to try again.',
    ),
    refreshRow,
    onWritten: (row) => setSelected((current) => current?.key === row.key ? row : current),
    onDuplicate: (document) => openNewDocument(duplicateSource(document, displayMode)),
    selectedCount: selectedRows.length,
    onEditSelected: (path) => void openBulkEditor(path.join('.')),
  });

  const [paste, setPaste] = useState<(ReturnType<typeof parsePaste> & {
    connectionId: string; database: string; collection: string;
  }) | null>(null);
  const pasteBlocked = editing.blocked ?? (edit ? 'Save or cancel the open edit first.' : null);
  const preparePaste = async (text?: string) => {
    if (pasteBlocked) return setError(pasteBlocked);
    setError(null);
    setNotice(null);
    setBulkFailure(null);
    if (text === undefined) {
      try {
        text = await navigator.clipboard.readText();
      } catch {
        setError('Could not read the clipboard. Allow clipboard access and try again.');
        return;
      }
    }
    if (useWorkspaceStore.getState().activeTabId !== tab.id) return;
    try {
      setPaste({ ...parsePaste(text), connectionId, database, collection });
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const confirmPaste = async (onDuplicateId: CollectionPasteInput['onDuplicateId']) => {
    if (!paste || pasteBlocked) return;
    setPaste(null);
    setEditorBusy(true);
    try {
      const result = await window.mongog.query.collectionPaste({
        connectionId, database, collection, documentsEjson: paste.documentsEjson, onDuplicateId,
      });
      if (result.insertedCount) {
        resetCount();
        useSchemaCache.getState().invalidate(connectionId, database, collection);
      }
      await reloadCurrentPage();
      const summary = `${result.insertedCount} inserted, ${result.skippedCount} skipped, ${result.failedCount} failed.`;
      if (result.firstError) setError(`${summary} ${result.firstError}`);
      else setNotice(summary);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setEditorBusy(false);
    }
  };

  const patchBulkEditor = (partial: Partial<BulkEditorState>) => {
    setBulkEditor((current) => {
      if (!current) return current;
      const changed = (Object.keys(partial) as Array<keyof BulkEditorState>)
        .some((key) => current[key] !== partial[key]);
      return changed ? { ...current, ...partial } : current;
    });
  };

  const startExport = async (format: ExportFormat, scope: ExportScope) => {
    if (!cursorId || !connectionId) return;
    setExportBusy(true);
    setError(null);
    try {
      const result = await window.mongog.exports.startCollection({
        connectionId,
        database,
        collection,
        cursorId,
        scope,
        format,
        filterEjson: criteria.filter || EMPTY_FILTER,
        ...(criteria.sort ? { sortEjson: criteria.sort } : {}),
        ...(criteria.projection ? { projectionEjson: criteria.projection } : {}),
        bsonMode: displayMode,
        columnOrder: columns,
      });
      useExportJobsStore.getState().register(connectionId, result);
      setExportOpen(false);
    } catch (caught) {
      if (scope === 'current-page' && isExpiredPageError(caught)) {
        setExportOpen(false);
        void reloadCurrentPage();
        setError('This page was idle for too long and has been reloaded. Export it again.');
      } else {
        setError(errorMessage(caught));
      }
    } finally {
      setExportBusy(false);
    }
  };

  if (!collection) {
    return <div style={s.empty}>This saved view has no collection. Edit its saved details to assign a namespace.</div>;
  }

  return (
    <div ref={panel.containerRef} style={s.container}>
      <div style={s.toolbar}>
        {selectedRows.length > 0 ? (
          <>
            <ToolbarButton
              secondary
              onClick={() => void openBulkEditor()}
              disabled={!canWriteSelection || busy || !!bulkEditor}
            >
              Edit selected ({selectedRows.length})
            </ToolbarButton>
            <ToolbarButton
              danger
              onClick={() => void deleteSelectedDocuments()}
              disabled={!canWriteSelection || busy || !!bulkEditor}
            >
              Delete selected ({selectedRows.length})
            </ToolbarButton>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={busy || !!bulkEditor}
              onClick={() => setSelectedRowKeys(new Set())}
            >
              Clear selection
            </button>
          </>
        ) : (
          <ToolbarButton onClick={() => openNewDocument()} disabled={readOnly || busy || !!bulkEditor}>New document</ToolbarButton>
        )}
        {!isConnected && connectionId && (
          <ToolbarButton secondary onClick={() => void connect(connectionId)} disabled={busy}>Connect</ToolbarButton>
        )}
        <SavedActions tab={tab} surface="documents" />
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="btn btn-quiet"
          aria-expanded={criteriaOpen}
          aria-controls={`criteria-${tab.id}`}
          onClick={() => updateTab(tab.id, { documentsCriteriaOpen: !criteriaOpen })}
        >
          {criteriaSummary}
        </button>
        <button
          type="button"
          className="btn btn-quiet"
          aria-label="Show column filter syntax"
          aria-expanded={help.open}
          title={columnFilterHelpText()}
          onClick={() => setHelp((current) => ({ ...current, open: !current.open }))}
        >
          Filter syntax
        </button>
        <button
          type="button"
          className="btn btn-quiet"
          onClick={() => void reloadCurrentPage()}
          disabled={busy || !!bulkEditor}
        >
          Refresh
        </button>
        <button type="button" className="btn btn-quiet" onClick={() => setExportOpen(true)} disabled={busy || !cursorId}>
          Export…
        </button>
        <button
          type="button"
          className="btn btn-quiet"
          aria-haspopup="menu"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            setMoreMenu({ x: rect.right - 220, y: rect.bottom + 2 });
          }}
        >
          More <Chevron open />
        </button>
        {moreMenu && (
          <ContextMenu
            x={moreMenu.x}
            y={moreMenu.y}
            onClose={() => setMoreMenu(null)}
            items={[
              {
                label: 'Import…',
                disabled: busy || readOnly || !isConnected,
                onSelect: () => useDataTransferStore.getState().open({
                  mode: 'file-import',
                  targetConnectionId: connectionId,
                  sourceDatabase: database,
                  sourceCollection: collection,
                }),
              },
              {
                label: 'Transfer matching documents…',
                disabled: busy || !isConnected,
                onSelect: () => useDataTransferStore.getState().open({
                  mode: 'connection-copy',
                  sourceConnectionId: connectionId,
                  sourceDatabase: database,
                  sourceCollection: collection,
                  filterSource: criteria.filter || EMPTY_FILTER,
                }),
              },
              {
                label: 'Open as Query',
                disabled: busy,
                onSelect: () => {
                  useWorkspaceStore.getState().openQuery({
                    connectionId,
                    database,
                    title: `${database}.${collection} query`,
                    editorContent: documentsQuery(collection, criteria, effectivePageSize),
                  });
                },
              },
              {
                label: 'Open in SQL',
                disabled: busy,
                onSelect: () => {
                  useWorkspaceStore.getState().openSql({
                    connectionId,
                    database,
                    title: `${database}.${collection} SQL`,
                    editorContent: sqlQueryTemplate(collection, effectivePageSize),
                  });
                },
              },
            ]}
          />
        )}
      </div>

      {paste && paste.connectionId === connectionId && paste.database === database && paste.collection === collection && (
        <PasteDialog connection={profile?.name ?? connectionId} database={database} collection={collection}
          count={paste.documentsEjson.length} hasId={paste.hasId} blocked={pasteBlocked}
          onCancel={() => setPaste(null)} onConfirm={(choice) => void confirmPaste(choice)} />
      )}

      {exportOpen && (
        <ExportDialog
          title={`Export ${database}.${collection}`}
          allowAllMatching
          unappliedCriteria={unappliedCriteria}
          busy={exportBusy}
          onCancel={() => setExportOpen(false)}
          onExport={(format, scope) => void startExport(format, scope)}
        />
      )}

      {help.open && (
        <ColumnFilterHelp
          examplesOpen={help.examplesOpen}
          onToggleExamples={() => setHelp((current) => ({ ...current, examplesOpen: !current.examplesOpen }))}
        />
      )}

      {criteriaOpen && (
        <CriteriaPanel
          tabId={tab.id}
          connectionId={connectionId}
          database={database}
          collection={collection}
          draft={draft}
          error={criteriaError}
          invalid={invalidCriteria}
          disabled={busy || !!bulkEditor}
          onDraftChange={setDraftCriteria}
          onValidationChange={handleCriteriaValidation}
          onApply={applyCriteria}
          onClear={clearCriteria}
        />
      )}

      {error && (
        <div style={s.error} role="alert">
          <span>{error}</span>
          <button type="button" className="btn" onClick={() => setError(null)}>Dismiss</button>
        </div>
      )}
      {bulkFailure && (
        <div
          style={s.bulkFailures}
          role="alert"
          data-testid={`bulk-${bulkFailure.operation}-failures`}
        >
          <strong>{bulkFailure.summary}</strong>
          <ul style={{ margin: '5px 0 0', paddingLeft: 20 }}>
            {bulkFailure.errors.map((item, index) => (
              <li key={`${item.rowNumber}:${index}`}>Row {item.rowNumber}: {item.message}</li>
            ))}
          </ul>
        </div>
      )}
      {notice && <div style={s.notice}>{notice}</div>}
      {!connectionId && (
        <div style={s.notice}>Assign a connection from this saved item’s details before loading documents.</div>
      )}
      {connectionId && !isConnected && (
        <div style={s.notice}>Connection is offline. Connect to run this saved document view.</div>
      )}
      {readOnly && <div style={s.notice}>Read-only connection — document changes are disabled.</div>}

      <div
        ref={panel.regionRef}
        aria-busy={loading}
        style={{
          position: 'relative', display: 'flex', flexDirection: 'column', flex: 1,
          minHeight: documentPanelOpen ? 120 : 0, overflow: 'hidden',
        }}
      >
        <DocumentsTable
          browser={{
            connectionId,
            database,
            collection,
            sortIndicators: sortIndicatorByColumn,
            columnFilters,
            columnFilterErrors,
            appliedFilter: criteria.filter,
            onSortColumn: applyColumnSort,
            onMoveColumn: moveColumn,
            onReset: () => updateTab(tab.id, {
              documentsColumnOrder: undefined,
              documentsColumnOrderManual: false,
            }),
            onColumnFilterChange: updateColumnFilter,
            onApplyFilters: applyCriteria,
            onClearFilters: criteria.filter.trim() === EMPTY_FILTER ? undefined : clearCriteria,
            onCellFilter: filterByCell,
            onPasteDocuments: preparePaste,
            pasteBlocked,
          }}
          columns={columns}
          rows={rows}
          loading={loading}
          displayMode={displayMode}
          openRowKey={selected?.key ?? null}
          selectedRowKeys={selectedRowKeys}
          selectionDisabled={busy || !!bulkEditor}
          onOpenRow={(row) => void selectRow(row)}
          onToggleRow={toggleRowSelection}
          onToggleAllRows={toggleAllRows}
          fetchFull={(envelope) => fetchFullEnvelope(
            envelope,
            'The complete document is too large and is no longer retained. Refresh to try again.',
          )}
          view={view}
          onView={setView}
          editing={editing}
        />
        {edit && (
          <CellEditor edit={edit} onSave={(change) => write(edit.row, change)} onClose={closeEdit} />
        )}
        {fetchState && (
          <LoadingOverlay
            label={fetchState.label}
            cancelling={fetchState.cancelling}
            onCancel={() => void cancelFetch()}
          />
        )}
      </div>

      {documentPanelOpen && (
        <>
          <div
            data-testid="document-panel-resizer"
            role="separator"
            aria-label="Resize document panel"
            aria-orientation="horizontal"
            title="Drag to resize document panel · double-click to reset"
            style={s.documentPanelResizer}
            onPointerDown={panel.beginPanelResize}
            onDoubleClick={panel.resetPanelHeight}
          />
          <div
            ref={panel.panelRef}
            data-testid="document-panel"
            style={{ ...s.editorPanel, height: panel.panelHeight ?? '38%' }}
          >
            {bulkEditor ? (
              <BulkEditorPanel
                tabId={tab.id}
                editor={bulkEditor}
                columns={columns}
                displayMode={displayMode}
                busy={editorBusy}
                onPatch={patchBulkEditor}
                onSave={() => void saveBulkUpdate()}
                onCancel={() => setBulkEditor(null)}
              />
            ) : (
              <DocumentEditorPanel
                tabId={tab.id}
                mode={editorMode}
                text={editorText}
                validationError={editorValidationError}
                selected={selected}
                displayMode={displayMode}
                projectionActive={projectionActive}
                canEdit={canEditSelection}
                busy={editorBusy}
                onTextChange={setEditorText}
                onValidationChange={setEditorValidationError}
                onEdit={() => {
                  if (selected) setEditorText(renderDocumentEnvelope(selected.envelope, displayMode, true));
                  setEditorMode('edit');
                }}
                onDelete={() => void deleteDocument()}
                onClose={() => { setSelected(null); setEditorText(''); }}
                onSave={() => void saveDocument()}
                onCancelEdit={() => {
                  setEditorText(selected ? renderDocumentEnvelope(selected.envelope, displayMode) : '');
                  setEditorMode('view');
                }}
              />
            )}
          </div>
        </>
      )}

      <DocumentsStatusBar
        working={busy}
        rowCount={rows.length}
        selectedCount={selectedRows.length}
        pageNumber={pageNumber}
        totalPages={totalPages}
        totalCount={totalCount}
        countLoading={countLoading}
        countError={countError}
        pageSizeValue={pageSizeOverride === undefined ? 'default' : String(pageSizeOverride)}
        pageSizeOptions={pageSizeOptions}
        navigationDisabled={busy || !!bulkEditor}
        pageSizeDisabled={busy || !!bulkEditor || editorMode !== 'view'}
        countDisabled={busy}
        canGoToPage={!!cursorId}
        hasPrevious={pageSkip > 0}
        hasNext={hasMore}
        onGoToPage={goToPage}
        onCalculateTotalCount={() => void calculateTotalCount()}
        onPageSizeChange={(value) => void changePageSize(value)}
        onPrevious={() => void fetchPage('previous')}
        onNext={() => void fetchPage('next')}
      />
    </div>
  );
}
