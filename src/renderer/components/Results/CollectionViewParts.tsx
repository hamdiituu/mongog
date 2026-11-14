/** Small presentational pieces of the collection Documents view. */
import { useEffect, useRef } from 'react';
import type { ColumnSortDirection } from '../../collection-column-sort.js';
import { s } from './collection-view-styles.js';

export function FilterSyntaxExample({
  title,
  path,
  source,
}: {
  title: string;
  path: string;
  source: string;
}) {
  return (
    <div style={s.filterHelpExample}>
      <strong style={s.filterHelpExampleTitle}>{title}</strong>
      <span style={s.filterHelpExamplePath}>{path}</span>
      <code style={s.filterHelpExampleCode}>{source}</code>
    </div>
  );
}

export function ToolbarButton({
  children,
  disabled = false,
  secondary = false,
  danger = false,
  onClick,
}: {
  children: React.ReactNode;
  disabled?: boolean;
  secondary?: boolean;
  danger?: boolean;
  onClick: () => void;
}) {
  const base = danger ? s.dangerButton : secondary ? s.secondaryButton : s.button;
  return (
    <button style={{ ...base, ...(disabled ? s.disabled : {}) }} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}

export function SelectionCheckbox({
  ariaLabel,
  checked,
  indeterminate,
  disabled,
  onChange,
}: {
  ariaLabel: string;
  checked: boolean;
  indeterminate: boolean;
  disabled: boolean;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      aria-label={ariaLabel}
      checked={checked}
      disabled={disabled}
      onChange={onChange}
    />
  );
}

export function ColumnSortIcon({ direction }: { direction: ColumnSortDirection }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {direction === 1 ? (
        <path d="M8 13V3m0 0L4.5 6.5M8 3l3.5 3.5" />
      ) : (
        <path d="M8 3v10m0 0l-3.5-3.5M8 13l3.5-3.5" />
      )}
    </svg>
  );
}

export function ColumnDragGripIcon() {
  return (
    <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">
      <circle cx="3" cy="4" r="1" />
      <circle cx="7" cy="4" r="1" />
      <circle cx="3" cy="8" r="1" />
      <circle cx="7" cy="8" r="1" />
      <circle cx="3" cy="12" r="1" />
      <circle cx="7" cy="12" r="1" />
    </svg>
  );
}
