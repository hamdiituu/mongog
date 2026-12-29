import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CELL_TYPES, cellProblem, convertCellText, editableCell, fieldPathProblem, parseCell, renameField,
  type CellType, type FieldChange,
} from './cell-edit.js';
import { errorMessage, type DocumentRow } from './document-rows.js';
import { fieldPath, tableField } from './result-columns.js';

export interface CellEdit {
  mode: 'value' | 'add' | 'rename';
  /** Complete, never shortened, so that the write can check for concurrent changes. */
  row: DocumentRow;
  /** For `add`, the object that gets the new field. */
  path: string[];
  rect: DOMRect;
  cell: HTMLElement | null;
}

const WIDTH = 340;

/** A small editor over one cell. Nothing is written before Save. */
export function CellEditor({ edit, onSave, onClose }: {
  edit: CellEdit;
  onSave: (change: FieldChange) => Promise<void>;
  onClose: () => void;
}) {
  const document = edit.row.value!;
  const [initial] = useState(() => edit.mode === 'add'
    ? { type: 'String' as CellType, text: '', name: '' }
    : { ...editableCell(document, edit.path), name: edit.mode === 'rename' ? edit.path.at(-1)! : '' });
  const [name, setName] = useState(initial.name);
  const [type, setType] = useState<CellType>(initial.type);
  const [text, setText] = useState(initial.text);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const panel = useRef<HTMLFormElement>(null);
  const changed = name !== initial.name || type !== initial.type || text !== initial.text;
  const missing = edit.mode === 'value' && tableField(document, edit.path).kind !== 'set';
  const title = edit.mode === 'add'
    ? `Add field${edit.path.length ? ` to ${fieldPath(edit.path)}` : ''}`
    : `${edit.mode === 'rename' ? 'Rename' : 'Edit'} ${fieldPath(edit.path)}`;

  // Also after a failed save, because disabled controls lose the focus.
  useLayoutEffect(() => {
    if (saving) return;
    const control = panel.current?.querySelector<HTMLElement>(edit.mode === 'add' && name ? 'textarea, select' : 'input, textarea, select');
    control?.focus();
    if (control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) control.select();
  }, [saving]);

  const close = () => {
    onClose();
    edit.cell?.focus({ preventScroll: true });
  };
  const latest = useRef({ changed, saving, onClose });
  useEffect(() => { latest.current = { changed, saving, onClose }; });
  useEffect(() => {
    // Leaving an untouched editor closes it. Typed text is never dropped silently.
    const outside = (event: PointerEvent) => {
      const { changed: dirty, saving: busy, onClose: leave } = latest.current;
      if (!dirty && !busy && !panel.current?.contains(event.target as Node)) leave();
    };
    window.addEventListener('pointerdown', outside);
    return () => window.removeEventListener('pointerdown', outside);
  }, []);

  const change = (): FieldChange | null => {
    if (edit.mode === 'rename') {
      if (!changed) return null;
      renameField(document, edit.path, name);
      return { kind: 'rename', path: edit.path, name };
    }
    const path = edit.mode === 'add' ? [...edit.path, name] : edit.path;
    const problem = edit.mode === 'add' ? fieldPathProblem(path) : cellProblem(document, path);
    if (problem) throw new Error(problem);
    if (edit.mode === 'add' && tableField(document, path).kind === 'set') {
      throw new Error(`This document already has a field named ${name}.`);
    }
    if (edit.mode === 'value' && !changed && !missing) return null;
    return { kind: 'set', path, valueEjson: parseCell(type, text) };
  };

  const save = async () => {
    if (saving) return;
    setError(null);
    try {
      const next = change();
      if (next) {
        setSaving(true);
        await onSave(next);
      }
      close();
    } catch (caught) {
      setSaving(false);
      setError(errorMessage(caught));
    }
  };

  const multiline = type === 'BSON' || type === 'String';
  const lines = Math.min(12, Math.max(type === 'BSON' ? 4 : 1, text.split('\n').length, Math.ceil(text.length / 44)));
  const control: React.CSSProperties = {
    width: '100%', boxSizing: 'border-box', padding: '5px 7px', borderRadius: 3,
    border: '1px solid var(--color-border-strong)', background: 'var(--color-input)', color: 'var(--color-text)',
    fontFamily: 'var(--font-mono)', fontSize: 12, lineHeight: 1.45, resize: 'vertical',
  };
  const height = 118 + (edit.mode === 'rename' ? 0 : lines * 18) + (edit.mode === 'add' ? 34 : 0);
  return createPortal(
    <form
      ref={panel}
      role="dialog"
      aria-label={title}
      style={{
        position: 'fixed', zIndex: 10_000, width: WIDTH, boxSizing: 'border-box',
        left: Math.max(6, Math.min(edit.rect.left, window.innerWidth - WIDTH - 6)),
        top: Math.max(6, Math.min(edit.rect.top, window.innerHeight - height - 6)),
        display: 'flex', flexDirection: 'column', gap: 7, padding: 9, borderRadius: 4,
        background: 'var(--color-panel-raised)', border: '1px solid var(--color-accent-text)',
        boxShadow: 'var(--shadow-overlay)', color: 'var(--color-text)', fontFamily: 'system-ui', fontSize: 12,
      }}
      onSubmit={(event) => { event.preventDefault(); void save(); }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape' && !saving) {
          event.preventDefault();
          close();
        } else if (event.key === 'Enter' && !event.shiftKey && event.target instanceof HTMLTextAreaElement
          && !event.nativeEvent.isComposing) {
          event.preventDefault();
          void save();
        }
      }}
    >
      <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</strong>
      {edit.mode !== 'value' && (
        <input aria-label="Field name" placeholder="Field name" value={name} disabled={saving}
          spellCheck={false} autoCapitalize="off" autoCorrect="off" style={control}
          onChange={(event) => setName(event.target.value)} />
      )}
      {edit.mode !== 'rename' && (
        <>
          {type === 'Boolean' ? (
            <select aria-label="Value" value={text} disabled={saving} style={control}
              onChange={(event) => setText(event.target.value)}>
              <option>true</option><option>false</option>
            </select>
          ) : type !== 'Null' && (
            <textarea aria-label="Value" value={text} disabled={saving}
              rows={multiline ? lines : 1} spellCheck={false} autoCapitalize="off" autoCorrect="off" style={control}
              onChange={(event) => setText(event.target.value)} />
          )}
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--color-text-muted)' }}>
            Type
            <select aria-label="Type" value={type} disabled={saving}
              style={{ ...control, width: 'auto', padding: '3px 6px' }}
              onChange={(event) => {
                const next = event.target.value as CellType;
                setText(next === initial.type && text === '' ? initial.text : convertCellText(
                  edit.mode === 'add' ? {} : document, edit.path, next, text,
                ));
                setType(next);
              }}>
              {CELL_TYPES.map((item) => <option key={item}>{item}</option>)}
            </select>
            {type === 'Date' && <span>UTC without a time zone</span>}
            {missing && <span>Not set yet</span>}
          </label>
        </>
      )}
      {error && <div role="alert" style={{ color: 'var(--color-danger)', overflowWrap: 'anywhere' }}>{error}</div>}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ flex: 1, color: 'var(--color-text-muted)', fontSize: 11 }}>
          {multiline && edit.mode !== 'rename' ? 'Enter saves, Shift+Enter adds a line' : 'Enter saves, Esc cancels'}
        </span>
        <button type="button" className="btn btn-quiet" disabled={saving} onClick={close}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </form>,
    window.document.body,
  );
}
