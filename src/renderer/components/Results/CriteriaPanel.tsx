import type { DocumentCriteriaText } from '../../../shared/domain/index.js';
import { RUN_SHORTCUT } from '../../keyboard-shortcut.js';
import type { CriteriaKind } from '../../monaco/object-expression-models.js';
import { CollectionCriteriaEditor } from './CollectionCriteriaEditor.js';
import { ToolbarButton } from './CollectionViewParts.js';
import { s } from './collection-view-styles.js';

/** Filter / Sort / Projection editors with their Clear and Apply actions. */
export function CriteriaPanel({
  tabId,
  connectionId,
  database,
  collection,
  draft,
  error,
  invalid,
  disabled,
  onDraftChange,
  onValidationChange,
  onApply,
  onClear,
}: {
  tabId: string;
  connectionId: string;
  database: string;
  collection: string;
  draft: DocumentCriteriaText;
  /** First criteria or column filter error, shown under the editors. */
  error: string | null;
  invalid: boolean;
  disabled: boolean;
  onDraftChange: (partial: Partial<DocumentCriteriaText>) => void;
  onValidationChange: (kind: CriteriaKind, message: string | null) => void;
  onApply: () => void;
  onClear: () => void;
}) {
  return (
    <div id={`criteria-${tabId}`} style={s.criteriaPanel}>
      <div style={s.criteriaRow}>
        <CollectionCriteriaEditor
          tabId={tabId}
          kind="filter"
          label="Filter"
          value={draft.filter}
          connectionId={connectionId}
          database={database}
          collection={collection}
          placeholder="{ status: 'active' }"
          onChange={(value) => onDraftChange({ filter: value })}
          onApply={onApply}
          onValidationChange={onValidationChange}
        />
        <div role="group" aria-label="Criteria actions" style={s.criteriaActions}>
          <ToolbarButton secondary onClick={onClear} disabled={disabled}>Clear</ToolbarButton>
          <ToolbarButton onClick={onApply} disabled={disabled || invalid} title={`Apply (${RUN_SHORTCUT})`}>Apply</ToolbarButton>
        </div>
      </div>
      <div style={s.criteriaRow}>
        <CollectionCriteriaEditor
          tabId={tabId}
          kind="sort"
          label="Sort"
          value={draft.sort}
          connectionId={connectionId}
          database={database}
          collection={collection}
          placeholder="{ createdAt: -1 }"
          onChange={(value) => onDraftChange({ sort: value })}
          onApply={onApply}
          onValidationChange={onValidationChange}
        />
        <CollectionCriteriaEditor
          tabId={tabId}
          kind="projection"
          label="Projection"
          value={draft.projection}
          connectionId={connectionId}
          database={database}
          collection={collection}
          placeholder="{ name: 1, status: 1 }"
          onChange={(value) => onDraftChange({ projection: value })}
          onApply={onApply}
          onValidationChange={onValidationChange}
        />
      </div>
      {error && <div style={s.criteriaError} role="alert">{error}</div>}
    </div>
  );
}
