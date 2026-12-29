import { useEffect, useRef, useState } from 'react';
import type { CollectionPasteInput } from '../../../shared/domain/index.js';
import { theme } from '../../theme.js';

type Choice = CollectionPasteInput['onDuplicateId'];

export function PasteDialog({ connection, database, collection, count, hasId, blocked, onCancel, onConfirm }: {
  connection: string;
  database: string;
  collection: string;
  count: number;
  hasId: boolean;
  blocked: string | null;
  onCancel: () => void;
  onConfirm: (choice: Choice) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [choice, setChoice] = useState<Choice>('skip');
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog ref={dialog} aria-label="Paste documents" onCancel={onCancel} style={{
      width: 420, padding: 18, borderRadius: 6, background: theme.colors.panel, color: theme.colors.text,
      border: `1px solid ${theme.colors.borderStrong}`, boxShadow: 'var(--shadow-overlay)',
      fontSize: 13, lineHeight: 1.5, overflowWrap: 'anywhere',
    }}>
      <strong style={{ fontSize: 15 }}>Paste {count} document{count === 1 ? '' : 's'}?</strong>
      <p>Connection <strong>{connection}</strong><br />
        Database <strong>{database}</strong><br />
        Collection <strong>{collection}</strong></p>
      {hasId && <fieldset style={{ border: 0, margin: 0, padding: 0, display: 'grid', gap: 5 }}>
        <legend style={{ padding: 0, marginBottom: 6 }}>If an _id already exists or appears again in this paste</legend>
        <label><input type="radio" name="duplicate" checked={choice === 'skip'}
          onChange={() => setChoice('skip')} /> Skip them</label>
        <label><input type="radio" name="duplicate" checked={choice === 'newId'}
          onChange={() => setChoice('newId')} /> Insert copies with a new _id</label>
      </fieldset>}
      <p style={{ color: theme.colors.textMuted }}>Existing documents will stay unchanged.</p>
      {blocked && <p role="alert">{blocked}</p>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn btn-primary" disabled={!!blocked} onClick={() => onConfirm(choice)}>Paste</button>
      </div>
    </dialog>
  );
}
