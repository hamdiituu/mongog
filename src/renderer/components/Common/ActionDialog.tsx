import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { theme } from '../../theme.js';

export function ActionDialog({
  title,
  description,
  inputLabel,
  children,
  completed = false,
  initialValue = '',
  requiredValue,
  confirmLabel,
  danger = false,
  busy = false,
  error,
  onCancel,
  onConfirm,
}: {
  title: string;
  description: string;
  inputLabel: string;
  children?: React.ReactNode;
  completed?: boolean;
  initialValue?: string;
  requiredValue?: string;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: (value: string) => void;
}) {
  const [value, setValue] = useState(initialValue);
  const inputId = useId();
  const valid = !completed && value.trim().length > 0 && (requiredValue === undefined || value === requiredValue);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onCancel]);

  return createPortal(
    <div
      role="presentation"
      style={{
        position: 'fixed', inset: 0, zIndex: 20_000, display: 'grid', placeItems: 'center',
        background: 'var(--color-backdrop)', padding: 24,
      }}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-label={title}
        style={{
          width: 'min(460px, 100%)', border: `1px solid ${theme.colors.borderStrong}`,
          borderRadius: 6, background: theme.colors.panel, color: theme.colors.text,
          boxShadow: 'var(--shadow-overlay)', fontFamily: 'system-ui',
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (valid && !busy) onConfirm(value);
        }}
      >
        <div style={{ padding: '14px 16px 9px', borderBottom: `1px solid ${theme.colors.border}` }}>
          <strong style={{ fontSize: 14 }}>{title}</strong>
        </div>
        <div style={{ padding: 16 }}>
          <div style={{ color: theme.colors.textMuted, fontSize: 12, lineHeight: 1.5, marginBottom: 13 }}>{description}</div>
          {!completed && (
            <>
              <label htmlFor={inputId} style={{ display: 'block', color: theme.colors.textMuted, fontSize: 12, marginBottom: 5 }}>{inputLabel}</label>
              <input
                autoFocus
                id={inputId}
                value={value}
                disabled={busy}
                onChange={(event) => setValue(event.target.value)}
                style={{
                  boxSizing: 'border-box', width: '100%', border: `1px solid ${theme.colors.borderStrong}`,
                  borderRadius: theme.radius, background: theme.colors.input, color: theme.colors.text,
                  padding: '7px 9px', outline: 0, fontSize: 12,
                }}
              />
              {children}
            </>
          )}
          {error && <div role="alert" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '40vh', overflow: 'auto', color: theme.colors.danger, fontSize: 12, marginTop: 9 }}>{error}</div>}
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '10px 16px', borderTop: `1px solid ${theme.colors.border}` }}>
          <button type="button" disabled={busy} onClick={onCancel} className="btn">{completed ? 'Close' : 'Cancel'}</button>
          {!completed && <button type="submit" disabled={!valid || busy} className={danger ? 'btn btn-danger' : 'btn btn-primary'}>
            {busy ? 'Working…' : confirmLabel}
          </button>}
        </div>
      </form>
    </div>,
    document.body,
  );
}
