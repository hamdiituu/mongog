import { bulkFieldPathError } from '../../../shared/collection-update.js';
import type { BsonDisplayMode } from '../../../shared/ejson/index.js';
import { theme } from '../../theme.js';
import { BulkFieldPathCombobox } from './BulkFieldPathCombobox.js';
import { ToolbarButton } from './CollectionViewParts.js';
import { s } from './collection-view-styles.js';
import { DocumentBsonEditor } from './DocumentBsonEditor.js';
import {
  displayModeLabel,
  type BulkEditorState,
  type DocumentRow,
  type EditorMode,
} from './document-rows.js';

const headerAlert: React.CSSProperties = {
  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: theme.colors.danger,
};

/** View, edit or create a single document. */
export function DocumentEditorPanel({
  tabId,
  mode,
  text,
  validationError,
  selected,
  displayMode,
  projectionActive,
  canEdit,
  busy,
  onTextChange,
  onValidationChange,
  onEdit,
  onDelete,
  onClose,
  onSave,
  onCancelEdit,
}: {
  tabId: string;
  mode: EditorMode;
  text: string;
  validationError: string | null;
  selected: DocumentRow | null;
  displayMode: BsonDisplayMode;
  projectionActive: boolean;
  canEdit: boolean;
  busy: boolean;
  onTextChange: (text: string) => void;
  onValidationChange: (message: string | null) => void;
  onEdit: () => void;
  onDelete: () => void;
  onClose: () => void;
  onSave: () => void;
  onCancelEdit: () => void;
}) {
  return (
    <>
      <div style={s.editorHeader}>
        <strong>{mode === 'new' ? 'New document' : mode === 'edit' ? 'Edit document' : 'Document'}</strong>
        <span style={{ flex: 1, color: 'var(--color-text-muted)' }}>
          {displayModeLabel(displayMode)}{projectionActive ? ' — projected documents cannot be edited' : ''}
        </span>
        {validationError && mode !== 'view' && (
          <span role="alert" title={validationError} style={{ ...headerAlert, maxWidth: 280 }}>
            {validationError}
          </span>
        )}
        {mode === 'view' ? (
          <>
            <ToolbarButton secondary onClick={onEdit} disabled={!canEdit || busy}>Edit</ToolbarButton>
            <ToolbarButton danger onClick={onDelete} disabled={!canEdit || busy}>Delete</ToolbarButton>
            <ToolbarButton secondary onClick={onClose}>Close</ToolbarButton>
          </>
        ) : (
          <>
            <ToolbarButton onClick={onSave} disabled={busy || !!validationError}>Save</ToolbarButton>
            <ToolbarButton secondary onClick={onCancelEdit} disabled={busy}>Cancel</ToolbarButton>
          </>
        )}
      </div>
      <DocumentBsonEditor
        tabId={tabId}
        value={text}
        readOnly={mode === 'view'}
        onChange={onTextChange}
        onSave={onSave}
        onValidationChange={onValidationChange}
        originalDocumentEjson={mode === 'edit' ? selected?.envelope.ejson : undefined}
      />
    </>
  );
}

/** Edit every selected document: set/remove one field, or replace the full documents. */
export function BulkEditorPanel({
  tabId,
  editor,
  columns,
  displayMode,
  busy,
  onPatch,
  onSave,
  onCancel,
}: {
  tabId: string;
  editor: BulkEditorState;
  columns: string[];
  displayMode: BsonDisplayMode;
  busy: boolean;
  onPatch: (partial: Partial<BulkEditorState>) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const fieldMode = editor.mode === 'field';
  const fieldPathError = fieldMode ? bulkFieldPathError(editor.fieldPath) : null;

  return (
    <>
      <div style={s.editorHeader}>
        <strong>Edit {editor.originals.length} selected document(s)</strong>
        <ToolbarButton secondary={!fieldMode} onClick={() => onPatch({ mode: 'field', validationError: null })}>
          Field
        </ToolbarButton>
        <ToolbarButton secondary={fieldMode} onClick={() => onPatch({ mode: 'replace', validationError: null })}>
          Full documents
        </ToolbarButton>
        <span style={{ flex: 1, color: 'var(--color-text-muted)' }}>{displayModeLabel(displayMode)}</span>
        {editor.validationError && (
          <span role="alert" title={editor.validationError} style={{ ...headerAlert, maxWidth: 300 }}>
            Invalid bulk update
          </span>
        )}
        <ToolbarButton onClick={onSave} disabled={busy || !!editor.validationError || !!fieldPathError}>
          Save
        </ToolbarButton>
        <ToolbarButton secondary onClick={onCancel} disabled={busy}>Cancel</ToolbarButton>
      </div>
      {fieldMode && (
        <div style={s.bulkControls}>
          <label htmlFor={`bulk-field-path-${tabId}`}>Field path</label>
          <BulkFieldPathCombobox
            id={`bulk-field-path-${tabId}`}
            columns={columns}
            value={editor.fieldPath}
            disabled={busy}
            invalid={!!fieldPathError}
            onChange={(value) => onPatch({ fieldPath: value, validationError: null })}
          />
          <label htmlFor={`bulk-field-operation-${tabId}`}>Operation</label>
          <select
            id={`bulk-field-operation-${tabId}`}
            aria-label="Bulk update field operation"
            style={s.bulkSelect}
            value={editor.fieldOperation}
            disabled={busy}
            onChange={(event) => onPatch({
              fieldOperation: event.target.value as 'set' | 'unset',
              validationError: null,
            })}
          >
            <option value="set">Set value</option>
            <option value="unset">Remove field</option>
          </select>
          {fieldPathError && (
            <span role="alert" style={{ color: theme.colors.danger }}>{fieldPathError}</span>
          )}
        </div>
      )}
      {fieldMode && editor.fieldOperation === 'unset' ? (
        <div style={{ ...s.empty, textAlign: 'left' }}>
          The selected field will be removed from every matching document.
        </div>
      ) : (
        <DocumentBsonEditor
          key={editor.mode}
          tabId={`${tabId}:bulk`}
          value={fieldMode ? editor.fieldValueText : editor.fullDocumentsText}
          readOnly={false}
          validationKind={fieldMode ? 'value' : 'document-array'}
          ariaLabel={fieldMode ? 'Bulk field BSON value' : 'Bulk documents BSON editor'}
          onChange={(value) => onPatch(fieldMode ? { fieldValueText: value } : { fullDocumentsText: value })}
          onSave={onSave}
          onValidationChange={(message) => onPatch({ validationError: message })}
        />
      )}
    </>
  );
}
