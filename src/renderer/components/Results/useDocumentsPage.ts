import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CollectionDocumentsPage,
  DocumentCriteriaText,
} from '../../../shared/domain/index.js';
import { renderBson } from '../../../shared/ejson/index.js';
import { nextPageStep, previousPageStep } from './document-paging.js';
import {
  EMPTY_FILTER,
  createDocumentRow,
  errorMessage,
  isCancellationError,
  isExpiredPageError,
  type DocumentFetchState,
  type DocumentRow,
} from './document-rows.js';

export interface LoadDocumentsOptions {
  pageSize?: number;
  /** Documents to skip (page start); omitted loads the first page. */
  skip?: number;
  /** Page starts visited before `skip`, used by Previous. */
  history?: number[];
  label?: string;
  /** Navigation keeps the visible page when the requested page fails. */
  keepRowsOnError?: boolean;
  preserveDocumentIds?: Set<string>;
}

interface ActiveDocumentFetch {
  operationId: string;
  cursorId: string | null;
  cancelled: boolean;
}

interface DocumentsPageOptions {
  connectionId: string;
  database: string;
  collection: string;
  /** Runtime owner of this tab's page handles. */
  ownerId: string;
  criteria: DocumentCriteriaText;
  isConnected: boolean;
  runtimeEpoch: number;
  pageSize: number;
  setError: (message: string | null) => void;
  setNotice: (message: string | null) => void;
  /** A new page replaced the rows: reset selection and editors. */
  onPageApplied: (rows: DocumentRow[], preserveDocumentIds?: Set<string>) => void;
  /** The connection runtime restarted and every page handle is gone. */
  onRuntimeRestart: () => void;
}

/**
 * Loads and pages the Documents view. ADR-0014: every page is an independent
 * skip/limit query; no server cursor is kept between pages, so idle time,
 * timeouts and reconnects cannot break paging.
 */
export function useDocumentsPage({
  connectionId,
  database,
  collection,
  ownerId,
  criteria,
  isConnected,
  runtimeEpoch,
  pageSize,
  setError,
  setNotice,
  onPageApplied,
  onRuntimeRestart,
}: DocumentsPageOptions) {
  const [rows, setRows] = useState<DocumentRow[]>([]);
  const [cursorId, setCursorId] = useState<string | null>(null);
  const [cursorPageSize, setCursorPageSize] = useState(pageSize);
  const [pageSkip, setPageSkip] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [fetchState, setFetchState] = useState<DocumentFetchState | null>(null);
  const pageHistory = useRef<number[]>([]);
  const activeFetch = useRef<ActiveDocumentFetch | null>(null);
  const latestPageSize = useRef(pageSize);
  const observedRuntimeEpoch = useRef(runtimeEpoch);
  const callbacks = useRef({ onPageApplied, onRuntimeRestart });

  useEffect(() => {
    callbacks.current = { onPageApplied, onRuntimeRestart };
  });

  useEffect(() => {
    latestPageSize.current = pageSize;
  }, [pageSize]);

  useEffect(() => {
    if (observedRuntimeEpoch.current === runtimeEpoch) return;
    observedRuntimeEpoch.current = runtimeEpoch;
    const active = activeFetch.current;
    if (active) active.cancelled = true;
    activeFetch.current = null;
    setFetchState(null);
    setCursorId(null);
    setHasMore(false);
    callbacks.current.onRuntimeRestart();
  }, [runtimeEpoch]);

  const applyPage = useCallback((
    page: CollectionDocumentsPage,
    preserveDocumentIds?: Set<string>,
  ) => {
    const nextRows = page.documents.map((envelope, index) =>
      createDocumentRow(envelope, page.skip + index),
    );
    setRows(nextRows);
    setPageSkip(page.skip);
    setHasMore(page.hasMore);
    callbacks.current.onPageApplied(nextRows, preserveDocumentIds);
  }, []);

  const loadPage = useCallback(async (options: LoadDocumentsOptions = {}) => {
    if (!connectionId || !collection || !isConnected) {
      setCursorId(null);
      setHasMore(false);
      return;
    }
    const operation: ActiveDocumentFetch = {
      operationId: crypto.randomUUID(),
      cursorId: null,
      cancelled: false,
    };
    const previous = activeFetch.current;
    if (previous) {
      previous.cancelled = true;
      void window.mongog.query.cancelFetch(connectionId, previous.operationId).catch(() => undefined);
    }
    activeFetch.current = operation;
    setFetchState({ operationId: operation.operationId, label: options.label ?? 'Loading documents…', cancelling: false });
    setError(null);
    setNotice(null);
    const isCurrent = () => !operation.cancelled && activeFetch.current === operation;
    try {
      const requestedPageSize = options.pageSize ?? latestPageSize.current;
      const requestPage = async (skip: number) => {
        const page = await window.mongog.query.collectionFind({
          connectionId,
          database,
          collection,
          tabId: ownerId,
          operationId: operation.operationId,
          filterEjson: criteria.filter || EMPTY_FILTER,
          ...(criteria.sort ? { sortEjson: criteria.sort } : {}),
          ...(criteria.projection ? { projectionEjson: criteria.projection } : {}),
          pageSize: requestedPageSize,
          skip,
        });
        operation.cursorId = page.cursorId;
        return page;
      };
      const retryPage = (skip: number, label: string) => {
        operation.operationId = crypto.randomUUID();
        setFetchState({ operationId: operation.operationId, label, cancelling: false });
        return requestPage(skip);
      };

      let history = options.history ?? [];
      let page = await requestPage(Math.max(0, Math.trunc(options.skip ?? 0)));
      // A reload after deletions can land past the last page: step back once,
      // then fall back to the first page.
      if (isCurrent() && page.documents.length === 0 && page.skip > 0) {
        const previousStep = previousPageStep(page.skip, requestedPageSize, history);
        history = previousStep.history;
        page = await retryPage(previousStep.skip, 'Loading previous page…');
        if (isCurrent() && page.documents.length === 0 && page.skip > 0) {
          history = [];
          page = await retryPage(0, 'Loading first page…');
        }
      }
      if (!isCurrent()) {
        await window.mongog.query.cursorClose(connectionId, page.cursorId).catch(() => undefined);
        return;
      }
      pageHistory.current = history;
      setCursorId(page.cursorId);
      setCursorPageSize(page.pageSize);
      applyPage(page, options.preserveDocumentIds);
    } catch (caught) {
      if (!operation.cancelled && !isCancellationError(caught)) {
        if (!options.keepRowsOnError) {
          setRows([]);
          setCursorId(null);
        }
        setError(errorMessage(caught));
      }
    } finally {
      if (activeFetch.current === operation) {
        activeFetch.current = null;
        setFetchState(null);
      }
    }
  }, [connectionId, database, collection, ownerId, criteria, applyPage, isConnected, setError, setNotice]);

  const loadPageRef = useRef(loadPage);
  useEffect(() => {
    loadPageRef.current = loadPage;
  }, [loadPage]);

  // Load the first page whenever the namespace or applied criteria change.
  useEffect(() => {
    void loadPageRef.current();
    return () => {
      const active = activeFetch.current;
      if (active) {
        active.cancelled = true;
        void window.mongog.query.cancelFetch(connectionId, active.operationId).catch(() => undefined);
      }
      if (connectionId) void window.mongog.query.closeOwner(connectionId, ownerId);
    };
  }, [
    connectionId,
    database,
    collection,
    ownerId,
    criteria.filter,
    criteria.sort,
    criteria.projection,
    // A restored tab mounts offline; load its first page once Connect succeeds.
    isConnected,
  ]);

  /** Re-query the visible page (after edits, Refresh, or an expired page handle). */
  const reloadCurrentPage = (preserveDocumentIds?: Set<string>) => loadPage({
    skip: pageSkip,
    history: pageHistory.current,
    pageSize: cursorPageSize,
    ...(preserveDocumentIds ? { preserveDocumentIds } : {}),
  });

  /**
   * Read one written document again and keep its row in place, also when it no
   * longer matches the filter or the sort. Returns null after a page reload.
   */
  const refreshRow = async (row: DocumentRow): Promise<DocumentRow | null> => {
    if (activeFetch.current) return null;
    const page = await window.mongog.query.collectionFind({
      connectionId,
      database,
      collection,
      tabId: `${ownerId}:row`,
      operationId: crypto.randomUUID(),
      filterEjson: `{"_id":{"$eq":${renderBson(row.value!._id, 'canonical', false)}}}`,
      pageSize: 1,
    });
    void window.mongog.query.cursorClose(connectionId, page.cursorId).catch(() => undefined);
    const envelope = page.documents[0];
    // A shortened value belongs to the page handle that read it.
    if (!envelope || envelope.truncated) {
      await reloadCurrentPage();
      return null;
    }
    const next = { ...createDocumentRow(envelope, row.absoluteIndex), key: row.key };
    setRows((current) => current.map((item) => item.key === row.key ? next : item));
    return next;
  };

  const fetchPage = async (direction: 'next' | 'previous') => {
    if (!cursorId) return;
    const step = direction === 'next'
      ? nextPageStep(pageSkip, rows.length, pageHistory.current)
      : previousPageStep(pageSkip, cursorPageSize, pageHistory.current);
    await loadPage({
      skip: step.skip,
      history: step.history,
      pageSize: cursorPageSize,
      label: direction === 'next' ? 'Loading next page…' : 'Loading previous page…',
      keepRowsOnError: true,
    });
  };

  /** Start over from the first page with a new page size. */
  const restartWithPageSize = async (nextPageSize: number) => {
    latestPageSize.current = nextPageSize;
    setPageSkip(0);
    pageHistory.current = [];
    setHasMore(false);
    await loadPage({ pageSize: nextPageSize });
  };

  const cancelFetch = async () => {
    const operation = activeFetch.current;
    if (!operation || operation.cancelled) return;
    operation.cancelled = true;
    setFetchState((current) => current?.operationId === operation.operationId
      ? { ...current, label: 'Cancelling…', cancelling: true }
      : current);
    setCursorId(null);
    setHasMore(false);
    try {
      await window.mongog.query.cancelFetch(connectionId, operation.operationId);
      if (operation.cursorId) {
        await window.mongog.query.cursorClose(connectionId, operation.cursorId).catch(() => undefined);
      }
    } finally {
      if (activeFetch.current === operation) {
        activeFetch.current = null;
        setFetchState(null);
      }
    }
  };

  /** Full values of oversized documents live on the page handle, which expires when idle. */
  const fetchFullEnvelope = async (envelope: DocumentRow['envelope'], unavailableMessage: string) => {
    if (!cursorId || !envelope.fullValueId) throw new Error(unavailableMessage);
    try {
      return await window.mongog.query.cursorFetchFull(connectionId, cursorId, envelope.fullValueId);
    } catch (caught) {
      if (!isExpiredPageError(caught)) throw caught;
      void reloadCurrentPage();
      throw new Error('This page was idle for too long and has been reloaded. Try again.');
    }
  };

  return {
    rows,
    cursorId,
    cursorPageSize,
    pageSkip,
    hasMore,
    fetchState,
    loading: fetchState !== null,
    loadPage,
    reloadCurrentPage,
    refreshRow,
    fetchPage,
    restartWithPageSize,
    cancelFetch,
    fetchFullEnvelope,
  };
}
