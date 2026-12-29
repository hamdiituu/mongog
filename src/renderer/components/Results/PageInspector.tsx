import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { renderBson, type BsonDisplayMode } from '../../../shared/ejson/index.js';
import { BsonSyntaxText } from '../Common/BsonSyntaxText.js';
import { Chevron } from '../Common/Icon.js';
import { s } from './collection-view-styles.js';
import { createDocumentRow, errorMessage, type DocumentRow } from './document-rows.js';
import {
  bsonTypeName, isExpanded, jsonLines, nodeText, searchLines, searchTree, setExpanded, visibleNodes,
  type JsonLine, type TreeExpansion, type TreeNode,
} from './page-tree.js';
import { completeDocuments, copyText, type FetchDocument } from './table-clipboard.js';

export type PageView = 'Table' | 'Tree' | 'JSON';

const ROW_HEIGHT = 22;
const COLLAPSED: TreeExpansion = { all: false, exceptions: new Set() };

/** Tree and JSON views of the loaded page. Neither runs the query again. */
export function PageInspector({ view, rows: pageRows, mode, fetchFull, query }: {
  view: Exclude<PageView, 'Table'>;
  rows: DocumentRow[];
  mode: BsonDisplayMode;
  fetchFull: FetchDocument;
  /** Query results sit in a card and need their own height limit. */
  query: boolean;
}) {
  // Keyed by the preview, so documents of an earlier page can never match.
  const [loaded, setLoaded] = useState(new Map<DocumentRow['envelope'], DocumentRow>());
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expansion, setExpansion] = useState(COLLAPSED);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [current, setCurrent] = useState(0);
  const deferredSearch = useDeferredValue(search);
  const scroll = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => pageRows.map((row) => loaded.get(row.envelope) ?? row), [pageRows, loaded]);
  const nodes = useMemo(() => view === 'Tree' ? visibleNodes(rows, expansion) : [], [view, rows, expansion]);
  const lines = useMemo(() => view === 'JSON' ? jsonLines(rows, mode) : [], [view, rows, mode]);
  const treeMatches = useMemo(
    () => view === 'Tree' ? searchTree(rows, deferredSearch, mode) : [],
    [view, rows, deferredSearch, mode],
  );
  const lineMatches = useMemo(() => searchLines(lines, deferredSearch), [lines, deferredSearch]);
  const matchCount = view === 'Tree' ? treeMatches.length : lineMatches.length;
  const matchIds = useMemo(() => new Set(view === 'Tree'
    ? treeMatches.map(({ id }) => id)
    : lineMatches.map((index) => lines[index]!.id)), [view, treeMatches, lineMatches, lines]);
  const currentId = view === 'Tree' ? treeMatches[current]?.id : lines[lineMatches[current] ?? -1]?.id;
  const shortened = rows.some((row) => !row.value && row.envelope.truncated);
  const widest = useMemo(() => lines.reduce((width, { text }) => Math.max(width, text.length), 0), [lines]);

  const virtual = useVirtualizer({
    count: view === 'Tree' ? nodes.length : lines.length,
    getScrollElement: () => scroll.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });

  useEffect(() => setCurrent(0), [deferredSearch, view, pageRows]);

  // Open the way to the current match first; the next effect scrolls to it.
  useEffect(() => {
    const match = treeMatches[current];
    if (match) setExpansion((value) => setExpanded(value, match.ancestors, true));
  }, [treeMatches, current]);
  const currentIndex = currentId === undefined ? -1
    : view === 'Tree' ? nodes.findIndex(({ id }) => id === currentId) : lineMatches[current]!;
  const scrolledTo = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (scrolledTo.current === currentId || (currentId !== undefined && currentIndex < 0)) return;
    scrolledTo.current = currentId;
    if (currentIndex >= 0) virtual.scrollToIndex(currentIndex, { align: 'center' });
  }, [currentId, currentIndex, virtual]);

  const loadFull = async (row: DocumentRow) => {
    setLoading(row.key);
    setError(null);
    try {
      const full = { ...createDocumentRow(await fetchFull(row.envelope), row.absoluteIndex), key: row.key };
      setLoaded((value) => new Map(value).set(row.envelope, full));
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(null);
    }
  };
  const copyPage = () => copyText(async () => renderBson(await completeDocuments(rows, fetchFull), mode, true, 'editable'));
  const step = (offset: number) => {
    if (matchCount) setCurrent((current + offset + matchCount) % matchCount);
  };
  const toggle = (node: TreeNode, open: boolean) => setExpansion((value) => setExpanded(value, [node.id], open));

  const focusNode = (index: number) => {
    const node = nodes[index];
    if (!node) return;
    setFocusedId(node.id);
    virtual.scrollToIndex(index);
  };
  const onTreeKeyDown = (event: React.KeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    const index = Math.max(0, nodes.findIndex(({ id }) => id === focusedId));
    const node = nodes[index];
    if (!node) return;
    const open = isExpanded(expansion, node.id);
    if (event.key === 'ArrowDown') focusNode(Math.min(nodes.length - 1, index + 1));
    else if (event.key === 'ArrowUp') focusNode(Math.max(0, index - 1));
    else if (event.key === 'Home') focusNode(0);
    else if (event.key === 'End') focusNode(nodes.length - 1);
    else if (event.key === 'ArrowRight') {
      if (node.expandable && !open) toggle(node, true);
      else if (node.expandable) focusNode(index + 1);
    } else if (event.key === 'ArrowLeft') {
      if (node.expandable && open) toggle(node, false);
      else if (node.parentId !== null) focusNode(nodes.findIndex(({ id }) => id === node.parentId));
    } else if ((event.key === 'Enter' || event.key === ' ') && node.expandable) toggle(node, !open);
    else return;
    event.preventDefault();
  };
  const activeIndex = nodes.findIndex(({ id }) => id === focusedId);
  const optionId = (index: number) => `${view}-node-${index}`;

  const loadButton = (row: DocumentRow) => (
    <button type="button" className="btn" style={{ height: 20, padding: '0 6px' }} tabIndex={-1}
      disabled={loading !== null}
      onClick={(event) => { event.stopPropagation(); void loadFull(row); }}>
      {loading === row.key ? 'Loading…' : 'Load full document'}
    </button>
  );
  const highlight = (id: string): React.CSSProperties => id === currentId
    ? { background: 'var(--color-selected)', boxShadow: 'inset 3px 0 var(--color-accent-text)' }
    : matchIds.has(id) ? { background: 'var(--color-selected)' } : {};
  const rowStyle = (start: number): React.CSSProperties => ({
    position: 'absolute', top: 0, left: 0, minWidth: '100%', height: ROW_HEIGHT, lineHeight: `${ROW_HEIGHT}px`,
    transform: `translateY(${start}px)`, whiteSpace: 'pre', fontFamily: 'var(--font-mono)', boxSizing: 'border-box',
  });

  const renderNode = (node: TreeNode, index: number, start: number) => {
    const open = isExpanded(expansion, node.id);
    const container = node.expandable || !!node.row || Array.isArray(node.value);
    const plain = node.row ? !node.row.value || !Object.hasOwn(node.row.value, '_id') : container;
    return (
      <div key={node.id} id={optionId(index)} role="treeitem" aria-level={node.depth + 1}
        aria-posinset={node.position} aria-setsize={node.siblings} aria-selected={node.id === focusedId}
        {...(node.expandable ? { 'aria-expanded': open } : {})}
        onClick={() => {
          setFocusedId(node.id);
          if (node.expandable && !window.getSelection()?.toString()) toggle(node, !open);
        }}
        style={{
          ...rowStyle(start), display: 'flex', gap: 6, paddingLeft: 8 + node.depth * 18, paddingRight: 8, width: '100%',
          cursor: node.expandable ? 'pointer' : 'default', ...highlight(node.id),
          ...(node.id === focusedId ? { outline: '1px solid var(--color-accent-text)', outlineOffset: -1 } : {}),
        }}>
        <span style={{ width: 12, flexShrink: 0 }}>{node.expandable && <Chevron open={open} />}</span>
        <span style={{ flexShrink: 0, color: node.row ? 'var(--color-text-faint)' : 'var(--color-syntax-property)' }}>
          {node.row ? `#${node.name}` : node.name}
        </span>
        <span style={{
          flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
          ...(container ? { color: 'var(--color-text-muted)' } : {}),
        }}>
          <NodeValue text={nodeText(node, mode)} plain={plain} />
        </span>
        {node.row?.envelope.truncated && loadButton(node.row)}
        <span style={{ width: 80, flexShrink: 0, color: 'var(--color-text-faint)' }}>
          {node.row ? 'Document' : bsonTypeName(node.value)}
        </span>
      </div>
    );
  };
  const renderLine = (line: JsonLine, start: number) => (
    <div key={line.id} style={{ ...rowStyle(start), padding: '0 10px', ...highlight(line.id) }}>
      <NodeValue text={line.text} plain={line.text.startsWith('/*')} />
      {line.shortened && <> {loadButton(line.shortened)}</>}
    </div>
  );

  return (
    <>
      <div style={{ ...s.toolbar, minHeight: 34, padding: '3px 10px', flexWrap: 'wrap' }}>
        <input type="search" aria-label="Search this page" placeholder="Search this page" value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          }}
          style={{ ...s.pageNumberInput, width: 200 }} />
        {deferredSearch && (
          <span role="status" style={{ color: 'var(--color-text-muted)' }}>
            {matchCount ? `${current + 1} of ${matchCount}` : 'No matches'} on this page
            {shortened ? ' · shortened documents are not searched' : ''}
          </span>
        )}
        <button type="button" className="btn btn-quiet" disabled={!matchCount} onClick={() => step(-1)}>Previous match</button>
        <button type="button" className="btn btn-quiet" disabled={!matchCount} onClick={() => step(1)}>Next match</button>
        <span style={{ flex: 1 }} />
        {view === 'Tree' ? (
          <>
            <button type="button" className="btn btn-quiet"
              onClick={() => setExpansion({ all: true, exceptions: new Set() })}>Expand all</button>
            <button type="button" className="btn btn-quiet" onClick={() => setExpansion(COLLAPSED)}>Collapse all</button>
          </>
        ) : (
          <button type="button" className="btn btn-quiet" disabled={rows.length === 0}
            onClick={() => void copyPage()}>
            Copy page
          </button>
        )}
      </div>
      {error && <div style={s.error} role="alert">{error}</div>}
      <div ref={scroll} data-testid={view === 'Tree' ? 'documents-tree' : 'documents-json'}
        style={{
          ...s.tableWrap, userSelect: 'text',
          ...(query ? { height: Math.min(300, virtual.getTotalSize() + 2), border: '1px solid var(--color-border)' } : {}),
        }}
        tabIndex={0}
        data-select-all="text"
        onCopy={(event) => {
          // Only the rows on screen exist, so copying everything has to take the page itself.
          const selection = window.getSelection();
          if (selection?.anchorNode !== event.currentTarget || selection.focusNode !== event.currentTarget) return;
          event.preventDefault();
          void copyPage();
        }}
        {...(view === 'Tree' ? {
          role: 'tree', 'aria-label': 'Documents on this page', onKeyDown: onTreeKeyDown,
          ...(activeIndex >= 0 ? { 'aria-activedescendant': optionId(activeIndex) } : {}),
        } : { role: 'region', 'aria-label': 'Documents on this page as JSON' })}>
        {rows.length === 0 && <div style={s.empty}>No documents on this page</div>}
        <div role="presentation" style={{
          position: 'relative', height: virtual.getTotalSize(), minWidth: '100%',
          ...(view === 'JSON' ? { width: `calc(${widest}ch + 20px)`, fontFamily: 'var(--font-mono)' } : {}),
        }}>
          {virtual.getVirtualItems().map(({ index, start }) => {
            const node = nodes[index];
            if (node) return renderNode(node, index, start);
            const line = lines[index];
            return line && renderLine(line, start);
          })}
        </div>
      </div>
    </>
  );
}

function NodeValue({ text, plain }: { text: string; plain: boolean }) {
  if (plain) return <>{text}</>;
  return <BsonSyntaxText text={text} />;
}
