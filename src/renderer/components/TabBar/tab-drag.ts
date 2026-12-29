import { useWorkspaceStore } from '../../stores/workspace.js';
import type { Destination } from '../../stores/editor-groups.js';

function locate(x: number, y: number, marker: HTMLElement, scroll: boolean): Destination | undefined {
  marker.hidden = true;
  const hit = document.elementFromPoint(x, y);
  const strip = hit?.closest<HTMLElement>('[data-strip]');
  const surface = hit?.closest<HTMLElement>('[data-group-surface]');
  if (strip) {
    const rect = strip.getBoundingClientRect();
    if (scroll) strip.scrollLeft += x < rect.left + 32 ? -12 : x > rect.right - 32 ? 12 : 0;
    const tabs = Array.from(strip.querySelectorAll('[data-tab-id]'), el => el.getBoundingClientRect());
    let index = tabs.findIndex(t => x < t.left + t.width / 2);
    if (index < 0) index = tabs.length;
    const left = tabs[index]?.left ?? tabs.at(-1)?.right ?? rect.left;
    Object.assign(marker.style, {
      left: Math.max(rect.left, Math.min(rect.right - 3, left - 1)) + 'px',
      top: rect.top + 2 + 'px', width: '3px', height: rect.height - 4 + 'px', opacity: '1',
    });
    marker.hidden = false;
    marker.dataset.preview = 'insert';
    return { group: Number(strip.dataset.strip), index };
  }
  if (surface) {
    const rect = surface.getBoundingClientRect();
    const ratio = (x - rect.left) / rect.width;
    const edge = ratio < 0.23 ? 'left' : ratio > 0.77 ? 'right' : undefined;
    Object.assign(marker.style, {
      left: rect.left + (edge === 'right' ? rect.width / 2 : 0) + 'px',
      top: rect.top + 'px', width: rect.width / (edge ? 2 : 1) + 'px',
      height: rect.height + 'px', opacity: '0.2',
    });
    marker.hidden = false;
    marker.dataset.preview = edge ?? 'center';
    return { group: Number(surface.dataset.groupSurface), edge };
  }
}

export function beginTabDrag(event: React.PointerEvent<HTMLElement>, id: string) {
  if (event.button !== 0 || !event.isPrimary || (event.target as Element).closest('input,[data-tab-close]')) return;
  const { currentTarget: tab, clientX, clientY, pointerId } = event;
  let frame = 0;
  let x = clientX, y = clientY;
  const marker = document.createElement('div');
  marker.style.cssText = 'position:fixed;pointer-events:none;background:var(--color-focus);z-index:10000';
  function tick() {
    locate(x, y, marker, true);
    frame = requestAnimationFrame(tick);
  }
  function move(e: PointerEvent) {
    if (e.pointerId !== pointerId) return;
    x = e.clientX;
    y = e.clientY;
    if (frame || Math.hypot(x - clientX, y - clientY) < 5) return;
    // Captured pointerup produces a click on the source even for an invalid drop.
    const suppress = (click: MouseEvent) => {
      click.stopPropagation();
      click.preventDefault();
    };
    tab.addEventListener('click', suppress, { capture: true, once: true });
    window.addEventListener('pointerup', () => {
      setTimeout(() => tab.removeEventListener('click', suppress, true), 0);
    }, { once: true, capture: true });
    tab.setPointerCapture(pointerId);
    document.body.append(marker);
    tick();
  }
  function cancel() {
    cancelAnimationFrame(frame);
    marker.remove();
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('pointerup', end, true);
    window.removeEventListener('pointercancel', cancel, true);
    window.removeEventListener('keydown', escape, true);
    window.removeEventListener('blur', cancel);
    tab.removeEventListener('lostpointercapture', cancel);
    if (tab.hasPointerCapture(pointerId)) tab.releasePointerCapture(pointerId);
  }
  function escape(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      cancel();
    }
  }
  function end(e: PointerEvent) {
    if (e.pointerId !== pointerId) return;
    const destination = frame && locate(e.clientX, e.clientY, marker, false);
    cancel();
    if (destination) useWorkspaceStore.getState().moveTab(id, destination);
  }
  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', end, true);
  window.addEventListener('pointercancel', cancel, true);
  window.addEventListener('keydown', escape, true);
  window.addEventListener('blur', cancel);
  tab.addEventListener('lostpointercapture', cancel);
}
