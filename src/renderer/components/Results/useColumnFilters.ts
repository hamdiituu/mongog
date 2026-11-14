import { useEffect, useRef, useState } from 'react';
import { compileColumnFilters } from '../../collection-column-filter.js';
import {
  deriveColumnFilters,
  rebuildFilterFromColumns,
  type OwnedColumnClauses,
} from '../../column-filter-sync.js';

/**
 * Column header filters. The Filter criteria text is the source of truth; the
 * column inputs mirror the clauses they can reproduce and rewrite the Filter
 * when edited (`onFilterRebuilt`).
 */
export function useColumnFilters(draftFilter: string, onFilterRebuilt: (filter: string) => void) {
  const [columnFilters, setColumnFilters] = useState<Record<string, string>>({});
  const [columnFilterErrors, setColumnFilterErrors] = useState<Record<string, string>>({});
  const ownedClauses = useRef<OwnedColumnClauses>({});
  const syncedFilter = useRef<string | null>(null);

  // Skip the text the columns just wrote so raw column input survives.
  useEffect(() => {
    if (draftFilter === syncedFilter.current) return;
    syncedFilter.current = draftFilter;
    const derived = deriveColumnFilters(draftFilter);
    if (!derived) return;
    ownedClauses.current = derived.owned;
    setColumnFilters(derived.columns);
    setColumnFilterErrors({});
  }, [draftFilter]);

  const updateColumnFilter = (column: string, value: string) => {
    const next = { ...columnFilters, [column]: value };
    if (!value) delete next[column];
    setColumnFilters(next);
    const rebuilt = rebuildFilterFromColumns(draftFilter, ownedClauses.current, next);
    if (rebuilt.kind === 'invalid-filter') {
      setColumnFilterErrors({ [column]: rebuilt.message });
      return;
    }
    if (rebuilt.kind === 'column-errors') {
      setColumnFilterErrors(rebuilt.errors);
      return;
    }
    setColumnFilterErrors({});
    ownedClauses.current = rebuilt.owned;
    syncedFilter.current = rebuilt.filter;
    onFilterRebuilt(rebuilt.filter);
  };

  /** Surface compile errors; true when every column filter is valid. */
  const validateColumnFilters = (): boolean => {
    const compiled = compileColumnFilters(columnFilters);
    setColumnFilterErrors(compiled.errors);
    return Object.keys(compiled.errors).length === 0;
  };

  const clearColumnFilters = () => {
    setColumnFilters({});
    setColumnFilterErrors({});
  };

  return {
    columnFilters,
    columnFilterErrors,
    updateColumnFilter,
    validateColumnFilters,
    clearColumnFilters,
  };
}
