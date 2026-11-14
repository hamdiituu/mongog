import { useState } from 'react';
import { theme } from '../../theme.js';
import { ToolbarButton } from './CollectionViewParts.js';
import { s } from './collection-view-styles.js';

/** Footer of the Documents view: counts, page navigation, total count and page size. */
export function DocumentsStatusBar({
  working,
  rowCount,
  selectedCount,
  pageNumber,
  totalPages,
  totalCount,
  countLoading,
  countError,
  pageSizeValue,
  pageSizeOptions,
  navigationDisabled,
  pageSizeDisabled,
  countDisabled,
  canGoToPage,
  hasPrevious,
  hasNext,
  onGoToPage,
  onCalculateTotalCount,
  onPageSizeChange,
  onPrevious,
  onNext,
}: {
  working: boolean;
  rowCount: number;
  selectedCount: number;
  pageNumber: number;
  totalPages: number | null;
  totalCount: number | null;
  countLoading: boolean;
  countError: string | null;
  /** `'default'` or the per-tab override as a string. */
  pageSizeValue: string;
  pageSizeOptions: Array<{ value: string; label: string }>;
  navigationDisabled: boolean;
  pageSizeDisabled: boolean;
  countDisabled: boolean;
  canGoToPage: boolean;
  hasPrevious: boolean;
  hasNext: boolean;
  /** Returns false when the page number is out of range, keeping the draft for correction. */
  onGoToPage: (pageNumber: number) => boolean;
  onCalculateTotalCount: () => void;
  onPageSizeChange: (value: string) => void;
  onPrevious: () => void;
  onNext: () => void;
}) {
  const [goToPageDraft, setGoToPageDraft] = useState('');
  const goToDisabled = navigationDisabled || !canGoToPage;

  return (
    <div style={s.status}>
      <span>{working ? 'Working…' : `${rowCount} document(s) · ${selectedCount} selected`}</span>
      <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span>Page {pageNumber.toLocaleString()}</span>
        {totalPages !== null && <span>of {totalPages.toLocaleString()}</span>}
        <input
          aria-label="Go to page"
          type="number"
          inputMode="numeric"
          min={1}
          {...(totalPages !== null ? { max: totalPages } : {})}
          placeholder="Go to"
          value={goToPageDraft}
          disabled={goToDisabled}
          onChange={(event) => setGoToPageDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || !goToPageDraft.trim()) return;
            if (onGoToPage(Number(goToPageDraft))) setGoToPageDraft('');
          }}
          style={{ ...s.pageNumberInput, ...(goToDisabled ? s.disabled : {}) }}
        />
        <button
          type="button"
          aria-label="Calculate total document count"
          aria-busy={countLoading}
          style={{
            ...s.secondaryButton,
            ...(countDisabled || countLoading ? s.disabled : {}),
            color: countError ? theme.colors.danger : totalCount === null ? 'var(--color-text)' : theme.colors.success,
          }}
          disabled={countDisabled || countLoading}
          onClick={onCalculateTotalCount}
        >
          {countLoading
            ? 'Total count: calculating…'
            : totalCount === null
              ? countError ? 'Total count: retry' : 'Total count: calculate'
              : `Total count: ${totalCount.toLocaleString()}`}
        </button>
        {countError && (
          <span role="alert" style={{ color: theme.colors.danger, maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={countError}>
            Count failed: {countError}
          </span>
        )}
        <label style={s.pageSizeLabel} title="Applies only to this collection tab">
          <span>Page size</span>
          <select
            aria-label="Documents page size"
            value={pageSizeValue}
            disabled={pageSizeDisabled}
            onChange={(event) => onPageSizeChange(event.target.value)}
            style={{ ...s.pageSizeSelect, ...(pageSizeDisabled ? s.disabled : {}) }}
          >
            {pageSizeOptions.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <ToolbarButton secondary onClick={onPrevious} disabled={navigationDisabled || !hasPrevious}>Previous</ToolbarButton>
        <ToolbarButton secondary onClick={onNext} disabled={navigationDisabled || !hasNext}>Next</ToolbarButton>
      </span>
    </div>
  );
}
