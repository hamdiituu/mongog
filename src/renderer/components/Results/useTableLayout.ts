import { useMemo, useState } from 'react';
import type { BsonDisplayMode } from '../../../shared/ejson/index.js';
import { reorderColumns } from '../../collection-column-filter.js';
import type { DocumentRow } from './document-rows.js';
import { fitColumn, resultColumns, type ResultColumn } from './result-columns.js';

export function useTableLayout(
  names: string[], rows: DocumentRow[], mode: BsonDisplayMode,
  onMove?: (source: string, target: string) => void, onReset?: () => void,
) {
  const [widths, setWidths] = useState<Record<string, number>>({});
  const [hidden, setHidden] = useState(new Set<string>());
  const [expanded, setExpanded] = useState(new Set<string>());
  const [order, setOrder] = useState<string[]>([]);
  const all = useMemo(() => resultColumns(names, rows, expanded, order), [names, rows, expanded, order]);
  const [pinned, setPinned] = useState(new Set<string>());
  const visible = useMemo(() => {
    const shown = all.filter(({ label }) => !hidden.has(label));
    return [...shown.filter(({ label }) => pinned.has(label)), ...shown.filter(({ label }) => !pinned.has(label))];
  }, [all, hidden, pinned]);
  const move = (source: string, target: string) => {
    if (onMove && !expanded.size) {
      const name = (label: string) => all.find((column) => column.label === label)?.path[0];
      const from = name(source);
      const to = name(target);
      if (from && to) onMove(from, to);
    } else {
      setOrder(reorderColumns(all.map(({ label }) => label), source, target));
    }
  };
  const toggle = (label: string) => {
    const next = new Set(hidden);
    if (!next.delete(label)) next.add(label);
    setHidden(next);
  };
  const pin = (label: string) => {
    const next = new Set(pinned);
    if (!next.delete(label)) next.add(label);
    setPinned(next);
  };
  const expand = (label: string, open: boolean) => {
    const next = new Set(expanded);
    if (open) next.add(label);
    else next.delete(label);
    setExpanded(next);
    if (onMove && !next.size) setOrder([]);
  };
  const fit = (column?: ResultColumn) => {
    const context = document.createElement('canvas').getContext('2d')!;
    context.font = '12px ' + getComputedStyle(document.documentElement).getPropertyValue('--font-mono');
    const next = { ...widths };
    for (const item of column ? [column] : all) {
      next[item.label] = fitColumn(item, rows, mode, (text) => context.measureText(text).width);
    }
    setWidths(next);
  };
  const reset = () => {
    setWidths({});
    setHidden(new Set());
    setPinned(new Set());
    setExpanded(new Set());
    setOrder([]);
    onReset?.();
  };
  return {
    all, visible, widths, setWidths, hidden, pinned, expanded, move, pin, expand, toggle, fit, reset,
    showAll: () => setHidden(new Set()),
  };
}

export type TableLayout = ReturnType<typeof useTableLayout>;
