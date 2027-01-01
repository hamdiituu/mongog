import { useEffect } from 'react';
import { useWorkspaceStore } from '../../stores/workspace.js';
import { TabBar } from './TabBar.js';

const minimum = 320;

export function EditorGrid({ children }: { children: React.ReactNode }) {
  const groups = useWorkspaceStore(s => s.groups);
  const split = groups.length > 1;
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) useWorkspaceStore.getState().openNote();
        return;
      }
      // Some layouts, such as Turkish on a Mac, type \ with Option and Shift. AltGr reports Ctrl and Alt.
      const modifier = e.metaKey || (e.ctrlKey && !e.altKey && !e.shiftKey);
      if (!modifier || e.key !== '\\') return;
      e.preventDefault();
      e.stopPropagation();
      const state = useWorkspaceStore.getState();
      const group = state.groups.findIndex(g => g.active === state.activeTabId);
      if (state.activeTabId && group >= 0) state.moveTab(state.activeTabId, { group, edge: 'right' });
    }
    window.addEventListener('keydown', shortcut, true);
    return () => window.removeEventListener('keydown', shortcut, true);
  }, []);
  return (
    <div style={{ flex: 1, minHeight: 0, overflowX: 'auto', display: 'grid',
      gridTemplateColumns: split ? groups.map(g => 'minmax(' + minimum + 'px,' + g.weight + 'fr)').join(' 1px ') : 'minmax(0,1fr)',
      gridTemplateRows: 'auto minmax(0,1fr)' }}>
      {Array.from({ length: groups.length || 1 }, (_, i) => (
        <div key={i} style={{ gridColumn: 2 * i + 1, gridRow: 1, minWidth: 0 }}>
          <TabBar group={i} actions={i >= groups.length - 1} />
        </div>
      ))}
      {groups.slice(1).map((_, i) => <Divider key={i} index={i} />)}
      {children}
    </div>
  );
}

function Divider({ index }: { index: number }) {
  function resize(el: HTMLElement, delta: number) {
    const state = useWorkspaceStore.getState();
    const strips = el.parentElement!.querySelectorAll('.workspace-tab-bar');
    const left = strips[index]!.clientWidth;
    const right = strips[index + 1]!.clientWidth;
    const width = Math.max(minimum, Math.min(left + right - minimum, left + delta));
    const total = Array.from(strips).reduce((n, strip) => n + strip.clientWidth, 0);
    state.resizeGroups(state.groups.map((g, i) => ({
      ...g, weight: (i === index ? width : i === index + 1 ? left + right - width : strips[i]!.clientWidth) / total,
    })));
  }
  const percent = useWorkspaceStore(s => {
    const left = s.groups[index]?.weight ?? 0;
    const right = s.groups[index + 1]?.weight ?? 0;
    return Math.round(100 * left / (left + right || 1));
  });
  return <div aria-valuenow={percent} role="separator" aria-label="Resize editor groups" aria-orientation="vertical" tabIndex={0}
    className="editor-group-divider"
    style={{ gridColumn: 2 * index + 2, gridRow: '1 / 3' }}
    onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }}
    onPointerMove={e => {
      const el = e.currentTarget;
      if (el.hasPointerCapture(e.pointerId)) resize(el, e.clientX - el.getBoundingClientRect().left);
    }}
    onKeyDown={e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      resize(e.currentTarget, e.key === 'ArrowLeft' ? -24 : 24);
    }}
  />;
}
