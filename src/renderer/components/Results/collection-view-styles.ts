/** Inline styles shared by the collection Documents view and its parts. */
import { theme } from '../../theme.js';

export const s: Record<string, React.CSSProperties> = {
  workspace: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, overflow: 'hidden' },
  contextBar: {
    minHeight: 36, display: 'flex', alignItems: 'stretch', gap: 4, padding: '0 10px',
    background: theme.colors.panel, borderBottom: `1px solid ${theme.colors.border}`, flexShrink: 0,
  },
  contextNamespace: {
    color: 'var(--color-warning-text)', display: 'flex', alignItems: 'center', marginRight: 12,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12,
  },
  viewButton: {
    border: 0, borderBottom: '2px solid transparent', background: 'transparent',
    color: theme.colors.textMuted, padding: '0 12px', fontSize: 12, cursor: 'pointer',
  },
  viewButtonActive: { color: theme.colors.text, borderBottomColor: theme.colors.accentHover },
  betaBadge: {
    fontSize: 9, lineHeight: '14px', padding: '0 5px', borderRadius: 8,
    border: `1px solid ${theme.colors.accentHover}`, color: theme.colors.accentHover,
    textTransform: 'uppercase', letterSpacing: 0.4, flexShrink: 0,
  },
  surface: { flex: 1, minHeight: 0, overflow: 'hidden' },
  container: { display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' },
  toolbar: {
    display: 'flex', gap: 6, padding: '5px 8px', background: 'var(--color-panel-raised)',
    borderBottom: '1px solid var(--color-input-soft)', alignItems: 'center', flexShrink: 0, fontSize: 12,
  },
  criteriaPanel: {
    padding: '9px 10px 10px', background: theme.colors.panel, borderBottom: `1px solid ${theme.colors.border}`,
    display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0,
  },
  criteriaHeader: {
    display: 'flex', alignItems: 'center', gap: 8, color: theme.colors.textMuted, fontSize: 11,
  },
  criteriaActions: { display: 'flex', alignItems: 'center', gap: 6 },
  criteriaGrid: {
    display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 8,
  },
  criteriaError: { color: theme.colors.danger, fontSize: 11 },
  button: {
    background: 'var(--color-accent)', color: '#fff', border: '1px solid var(--color-accent-hover)', padding: '3px 9px',
    borderRadius: 2, fontSize: 11, cursor: 'pointer', whiteSpace: 'nowrap',
  },
  secondaryButton: {
    background: 'var(--color-input-soft)', color: 'var(--color-text)', border: '1px solid var(--color-border-strong)', padding: '3px 9px',
    borderRadius: 2, fontSize: 11, cursor: 'pointer', whiteSpace: 'nowrap',
  },
  dangerButton: {
    background: 'var(--color-danger-button)', color: '#fff', border: '1px solid #b33a3a', padding: '3px 9px',
    borderRadius: 2, fontSize: 11, cursor: 'pointer', whiteSpace: 'nowrap',
  },
  disabled: { opacity: 0.45, cursor: 'default' },
  error: {
    padding: '6px 10px', color: '#f7b3b3', background: 'var(--color-danger-surface)', borderBottom: '1px solid #6f2929',
    fontSize: 11, display: 'flex', justifyContent: 'space-between', gap: 8,
  },
  notice: {
    padding: '5px 10px', color: 'var(--color-success-text)', background: 'var(--color-success-surface)', borderBottom: '1px solid var(--color-success-border)',
    fontSize: 11,
  },
  tableWrap: { flex: 1, minHeight: 0, overflow: 'auto', fontSize: 12 },
  table: { borderCollapse: 'collapse', width: '100%', tableLayout: 'fixed' },
  th: {
    padding: 0, textAlign: 'left', background: 'var(--color-panel)', color: 'var(--color-text-muted)',
    borderBottom: '1px solid var(--color-border)', position: 'sticky', top: 0, whiteSpace: 'nowrap',
    fontWeight: 500, fontSize: 11, zIndex: 1, overflow: 'visible',
  },
  columnTitle: { display: 'flex', alignItems: 'center', position: 'relative', gap: 5, padding: '4px 7px 2px' },
  columnSortControl: {
    minWidth: 0, flex: 1, display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer',
    color: 'var(--color-text-muted)', outline: 0,
  },
  sortBadge: {
    flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 1,
    color: 'var(--color-accent-hover)', fontWeight: 700,
  },
  sortPriority: { fontSize: 9, lineHeight: 1, fontVariantNumeric: 'tabular-nums' },
  filterHelp: {
    padding: '8px 10px', color: 'var(--color-text-muted)', background: 'var(--color-panel)',
    borderBottom: '1px solid var(--color-border)', fontSize: 11, flexShrink: 0,
    maxHeight: 'min(360px, 45vh)', overflow: 'auto',
  },
  filterHelpHeader: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 },
  filterHelpQuick: { lineHeight: 1.8 },
  filterHelpGrid: {
    display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
    gap: 7, marginTop: 9,
  },
  filterHelpExample: {
    minWidth: 0, padding: '7px 8px', border: '1px solid var(--color-border)',
    borderRadius: 3, background: 'var(--color-input-soft)',
  },
  filterHelpExampleTitle: { display: 'block', color: 'var(--color-text)', marginBottom: 4 },
  filterHelpExamplePath: {
    display: 'block', color: 'var(--color-text-faint)', marginBottom: 4,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  },
  filterHelpExampleCode: {
    display: 'block', overflowX: 'auto', padding: '4px 6px', borderRadius: 2,
    background: 'var(--color-input)', color: 'var(--color-warning-text)',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', whiteSpace: 'nowrap',
  },
  resizeHandle: {
    position: 'absolute', top: 0, right: -3, width: 7, height: '100%', cursor: 'col-resize', zIndex: 3,
  },
  td: {
    padding: '3px 8px', borderBottom: '1px solid var(--color-border)', maxWidth: 340,
    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  },
  row: { cursor: 'pointer' },
  selectedRow: { background: 'var(--color-selected)' },
  bulkSelectedRow: { boxShadow: 'inset 3px 0 var(--color-accent)' },
  rowNumber: { color: 'var(--color-text-faint)', fontSize: 10, width: 68 },
  selectionCell: { display: 'flex', alignItems: 'center', gap: 7 },
  empty: { flex: 1, padding: 28, color: 'var(--color-text-faint)', fontSize: 12, textAlign: 'center' },
  emptyTableCell: {
    height: 86, padding: 20, color: 'var(--color-text-faint)', fontSize: 12,
    textAlign: 'center', borderBottom: '1px solid var(--color-border)',
  },
  editorPanel: {
    minHeight: 120, display: 'flex', flexDirection: 'column',
    borderTop: '1px solid var(--color-border)', background: 'var(--color-app)', flexShrink: 0,
  },
  documentPanelResizer: {
    height: 5, flexShrink: 0, cursor: 'row-resize', background: 'var(--color-panel-raised)',
    borderTop: '1px solid var(--color-border)', borderBottom: '1px solid var(--color-border)',
  },
  editorHeader: {
    display: 'flex', alignItems: 'center', gap: 6, padding: '5px 8px', background: 'var(--color-panel)',
    borderBottom: '1px solid var(--color-border)', fontSize: 11,
  },
  bulkControls: {
    display: 'flex', alignItems: 'center', gap: 8, padding: '7px 8px',
    background: 'var(--color-panel-raised)', borderBottom: '1px solid var(--color-border)',
    fontSize: 11, flexWrap: 'wrap',
  },
  bulkSelect: {
    border: '1px solid var(--color-border-strong)', borderRadius: 3,
    background: 'var(--color-input-soft)', color: 'var(--color-text)', padding: '4px 7px', fontSize: 11,
  },
  bulkFailures: {
    padding: '6px 10px', color: '#f7b3b3', background: 'var(--color-danger-surface)',
    borderBottom: '1px solid #6f2929', fontSize: 11, maxHeight: 150, overflow: 'auto',
  },
  editor: {
    flex: 1, resize: 'none', border: 0, outline: 0, padding: 10, background: 'var(--color-input)',
    color: 'var(--color-text)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: 12, lineHeight: 1.45,
  },
  status: {
    display: 'flex', justifyContent: 'space-between', gap: 10, padding: '3px 8px', fontSize: 11,
    color: 'var(--color-text-muted)', background: 'var(--color-panel)', borderTop: '1px solid var(--color-border)', flexShrink: 0,
  },
  pageSizeLabel: {
    display: 'inline-flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap',
  },
  pageSizeSelect: {
    height: 23, minWidth: 82, padding: '1px 22px 1px 7px', borderRadius: 3,
    border: '1px solid var(--color-border-strong)', background: 'var(--color-input-soft)',
    color: 'var(--color-text)', fontSize: 11, outline: 'none', cursor: 'pointer',
  },
  pageNumberInput: {
    height: 23, width: 64, padding: '1px 6px', borderRadius: 3, boxSizing: 'border-box',
    border: '1px solid var(--color-border-strong)', background: 'var(--color-input-soft)',
    color: 'var(--color-text)', fontSize: 11, outline: 'none',
  },
};
