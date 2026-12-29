import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AuditLogEntry } from '../../../shared/domain/index.js';
import { useWorkspaceStore } from '../../stores/workspace.js';

/** The script an activity log entry ran; long ones are stored shortened and have none. */
export function historySource(entry: AuditLogEntry): string | null {
  const source = entry.action === 'query.execute' ? entry.detail?.source : null;
  return typeof source === 'string' && source.trim() ? source : null;
}

export function openHistoryEntry(entry: AuditLogEntry): void {
  const source = historySource(entry);
  if (!source) return;
  const { openQuery, setActiveTab } = useWorkspaceStore.getState();
  setActiveTab(openQuery({
    connectionId: entry.connectionId ?? null,
    ...(entry.database ? { database: entry.database } : {}),
    editorContent: source,
  }));
}

/** Lists the latest scripts of a connection; a chosen one opens in a new tab. */
export function QueryHistory({ connectionId }: { connectionId: string }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [entries, setEntries] = useState<AuditLogEntry[] | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const open = anchor !== null;

  useEffect(() => {
    if (!open) return;
    let current = true;
    setEntries(null);
    setError(null);
    window.mongog.audit.list({ connectionId, action: 'query.execute' }, { limit: 200, offset: 0 }).then(
      (page) => {
        if (!current) return;
        const seen = new Set<string>();
        setEntries(page.entries.filter((entry) => {
          const key = `${entry.database}\n${historySource(entry)?.trim()}`;
          return historySource(entry) && !seen.has(key) && seen.add(key);
        }));
      },
      (caught: unknown) => { if (current) setError(caught instanceof Error ? caught.message : String(caught)); },
    );
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !button.current?.contains(target)) setAnchor(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setAnchor(null);
      button.current?.focus();
    };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape);
    return () => {
      current = false;
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', escape);
    };
  }, [open, connectionId]);

  const wanted = text.trim().toLocaleLowerCase();
  const shown = entries?.filter((entry) => historySource(entry)!.toLocaleLowerCase().includes(wanted));

  return (
    <>
      <button
        ref={button}
        type="button"
        className="btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Opens an earlier script of this connection in a new tab"
        onClick={(event) => setAnchor(open ? null : event.currentTarget.getBoundingClientRect())}
      >
        History
      </button>
      {anchor && createPortal(
        <div
          ref={panel}
          role="dialog"
          aria-label="Query history"
          className="query-history"
          style={{ left: Math.max(6, Math.min(anchor.left, window.innerWidth - 446)), top: anchor.bottom + 4 }}
        >
          <input
            autoFocus
            aria-label="Search query history"
            placeholder="Search scripts"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          {error && <p role="alert">{error}</p>}
          {!error && !shown && <p>Loading…</p>}
          {shown?.length === 0 && <p>{wanted ? 'No script contains this text.' : 'No scripts yet.'}</p>}
          <ul>
            {shown?.map((entry) => (
              <li key={entry.id}>
                <button type="button" title={historySource(entry)!.slice(0, 2000)} onClick={() => { setAnchor(null); openHistoryEntry(entry); }}>
                  <code>{historySource(entry)!.trim()}</code>
                  <small>
                    {entry.database} · {new Date(entry.startedAt).toLocaleString()}
                    {entry.status === 'success' ? '' : ` · ${entry.status}`}
                  </small>
                </button>
              </li>
            ))}
          </ul>
        </div>,
        document.body,
      )}
    </>
  );
}
